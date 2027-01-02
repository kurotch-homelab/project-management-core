using System.Text.RegularExpressions;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

namespace ProjectManagement.Agent.Sync;

public sealed class ActivityCollector(DeviceProfile profile, Func<SafeFileHandle, string> identify,
    Func<string, string?>? resolveForTest = null)
{
    static readonly Regex ScpOrigin = new(@"^(?:[\w.-]+@)?([\w.-]+):([^/\\][^\\]*)$", RegexOptions.NonBacktracking);
    static readonly Regex AbsolutePath = new(@"(?:^|\s)(?:/[^\s]+|[A-Za-z]:[/\\]|\\\\)", RegexOptions.NonBacktracking);
    readonly Dictionary<string, string?> resolved = [];
    readonly HashSet<string> checkedFolders = [];
    readonly Dictionary<string, (long Size, long Modified)> unchanged = [];
    bool changed = true;
    internal static readonly EnumerationOptions Options = new()
    {
        RecurseSubdirectories = true,
        IgnoreInaccessible = true,
        AttributesToSkip = FileAttributes.ReparsePoint,
        MaxRecursionDepth = 64
    };
    public static string Root(string source) => Path.Combine(
        Environment.GetEnvironmentVariable(source == "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME") ??
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "." + source),
        source == "claude" ? "projects" : "sessions");
    public void Collect(string source, string root, long from, long now, CancellationToken token)
    {
        checkedFolders.Clear();
        if (!Directory.Exists(root)) return;
        foreach (var path in Directory.EnumerateFiles(root, source == "claude" ? "*.jsonl" : "rollout-*.jsonl", Options))
        {
            token.ThrowIfCancellationRequested();
            try
            {
                var file = new FileInfo(path);
                var mark = (file.Length, file.LastWriteTimeUtc.Ticks);
                if (unchanged.TryGetValue(path, out var previous) && previous == mark) continue;
                using var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 65536);
                var id = DeviceProfile.Hash(source + identify(input.SafeFileHandle));
                if (Read(source, input, id, from, now, token)) unchanged[path] = mark;
                else unchanged.Remove(path);
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
    internal static string Stamp(Stream input, long n)
    {
        input.Position = Math.Max(0, n - 64);
        Span<byte> buf = stackalloc byte[(int)(n - input.Position)];
        input.ReadExactly(buf);
        return Convert.ToHexString(SHA256.HashData(buf));
    }
    bool Read(string source, Stream input, string id, long from, long now, CancellationToken token)
    {
        var cursor = profile.Rows("SELECT n,cwd,stamp FROM cursors WHERE id=$p0", id).FirstOrDefault();
        long n = cursor == null ? 0 : long.Parse(cursor[0]);
        var place = cursor?[1] ?? "";
        if (input.Length < n || cursor != null && Stamp(input, n) != cursor[2]) { n = 0; place = ""; profile.Run("DELETE FROM resolved_ranges WHERE file=$p0", "time-" + id); }
        input.Position = n;
        using var tx = profile.Transaction();
        long complete = n; string committedPlace = place; bool unresolved = false;
        bool caughtUp = true; var deferred = new DeferredLines(profile, "time-" + id); long start = n;
        foreach (var line in deferred.Read(input, token))
        {
            try
            {
                if (line.Skip is { } skip) place = skip.Place;
                else
                {
                    using var doc = JsonDocument.Parse(line.Bytes);
                    if (DateTimeOffset.TryParse(S(doc.RootElement, "timestamp"), out var time) &&
                        time.ToUnixTimeSeconds() >= now && time.ToUnixTimeSeconds() <= now + 60)
                    {
                        caughtUp = false; break;
                    }
                    try { Parse(source, doc.RootElement, ref place, from, now); }
                    catch (WorkspaceUnavailable) { unresolved = true; caughtUp = false; place = ""; }
                }
            }
            catch (JsonException) { }
            if (!unresolved) { complete = line.End; committedPlace = place; }
            else if (place.Length > 0) deferred.Complete(start, line.End, place, "");
            start = line.End;
        }
        deferred.Save(input, complete);
        profile.Run("INSERT OR REPLACE INTO cursors VALUES($p0,$p1,$p2,$p3)", id, complete, committedPlace, Stamp(input, complete));
        tx.Commit();
        return caughtUp;
    }
    internal static IEnumerable<(long End, ReadOnlyMemory<byte> Bytes)> Lines(Stream input, CancellationToken token)
    {
        long position = input.Position;
        var buffer = new byte[65536];
        using var line = new MemoryStream();
        for (int count; (count = input.Read(buffer)) > 0;)
        {
            token.ThrowIfCancellationRequested();
            int start = 0;
            while (start < count)
            {
                int lf = Array.IndexOf(buffer, (byte)10, start, count - start);
                int until = lf < 0 ? count : lf;
                if (line.Length <= 8 * 1024 * 1024) line.Write(buffer, start, until - start);
                position += until - start; start = until;
                if (lf < 0) break;
                start++; position++;
                yield return (position, line.Length <= 8 * 1024 * 1024 ? line.GetBuffer().AsMemory(0, (int)line.Length) : ReadOnlyMemory<byte>.Empty);
                line.SetLength(0);
            }
        }
    }
    internal static string S(JsonElement e, string k) => e.ValueKind == JsonValueKind.Object && e.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : "";
    public IReadOnlyDictionary<string, string?> Resolved => resolved;
    public string DeferredMessage => resolved.ContainsValue(null) ? "Git で作業場所を確認できず、一部の記録を保留しています。Git をインストールし、所有者を確認したリポジトリだけを safe.directory に追加してください。" : "";
    internal void RetryWorkspaces() => checkedFolders.Clear();
    internal sealed class WorkspaceUnavailable : IOException { }
    internal string Place(string cwd)
    {
        if (!Path.IsPathFullyQualified(cwd)) return "";
        if (!checkedFolders.Add(cwd) && resolved.TryGetValue(cwd, out var hit)) return hit ?? throw new WorkspaceUnavailable();
        var lookup = "folder-" + DeviceProfile.Hash(cwd);
        var label = resolveForTest != null ? resolveForTest(cwd) : Directory.Exists(cwd) ? WorkspaceName(cwd) : null;
        if (label == null) { if (!Directory.Exists(cwd)) return resolved[cwd] = profile.Get(lookup); resolved[cwd] = null; throw new WorkspaceUnavailable(); }
        label = SafeLabel(label);
        var k = DeviceProfile.Hash(label.Contains('/') ? "repo:" + label : "folder:" + FolderRoot(cwd));
        profile.Set(lookup, k);
        profile.Run("INSERT OR IGNORE INTO places(k,label) VALUES($p0,$p1)", k, label);
        return resolved[cwd] = k;
    }
    internal static string FolderRoot(string cwd)
    {
        for (var dir = new DirectoryInfo(cwd); dir != null; dir = dir.Parent)
            if (Path.Exists(Path.Combine(dir.FullName, ".git"))) return dir.FullName;
        return cwd;
    }
    // Read literal HostName mappings only. Dynamic or unmatched aliases retain their origin spelling.
    static string SshHost(string alias, string config)
    {
        bool applies = false;
        try
        {
            foreach (var raw in File.ReadLines(config))
            {
                var fields = raw.Split('#')[0].Trim().Split([' ', '\t', '='], StringSplitOptions.RemoveEmptyEntries);
                if (fields.Length < 2) continue;
                if (fields[0].Equals("Host", StringComparison.OrdinalIgnoreCase))
                    applies = fields.Skip(1).Contains(alias, StringComparer.OrdinalIgnoreCase);
                else if (fields[0].Equals("Match", StringComparison.OrdinalIgnoreCase)) applies = false;
                else if (applies && fields[0].Equals("HostName", StringComparison.OrdinalIgnoreCase))
                    return Uri.CheckHostName(fields[1]) != UriHostNameType.Unknown ? fields[1] : alias;
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        return alias;
    }
    public static string? WorkspaceName(string cwd, string? sshConfig = null)
    {
        var dir = new DirectoryInfo(cwd);
        for (; dir != null; dir = dir.Parent)
        {
            if (!Path.Exists(Path.Combine(dir.FullName, ".git"))) continue;
            var start = new ProcessStartInfo("git") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = dir.FullName };
            foreach (var arg in new[] { "config", "--local", "--get", "remote.origin.url" }) start.ArgumentList.Add(arg);
            try
            {
                using var p = Process.Start(start); if (p == null) return null;
                var output = p.StandardOutput.ReadToEndAsync();
                if (!p.WaitForExit(3000)) { p.Kill(true); return null; }
                var remote = output.GetAwaiter().GetResult().Trim();
                if (p.ExitCode == 1 && remote == "") return dir.Name;
                if (p.ExitCode != 0) return null;
                if (!remote.Contains("://") && ScpOrigin.Match(remote) is { Success: true } scp && scp.Groups[1].Length > 1)
                    remote = "ssh://" + scp.Groups[1].Value + "/" + scp.Groups[2].Value;
                if (!Uri.TryCreate(remote, UriKind.Absolute, out var uri) || uri.Scheme is not ("https" or "http" or "ssh") || uri.Host.Length == 0) return dir.Name;
                var parts = uri.AbsolutePath.Trim('/').Split('/');
                if (parts.Length < 2) return dir.Name;
                var host = uri.Scheme == "ssh" ? SshHost(uri.IdnHost, sshConfig ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ssh", "config")) : uri.IdnHost;
                var name = (host + "/" + string.Join("/", parts)).ToLowerInvariant();
                if (name.EndsWith(".git")) name = name[..^4];
                return Valid(name) ? name : dir.Name;
            }
            catch (System.ComponentModel.Win32Exception) { return null; }
        }
        var label = new DirectoryInfo(cwd).Name;
        return Valid(label) ? label : null;
    }
    public static string SafeLabel(string label)
    {
        var clean = ReportRedactor.Inline(label, "作業場所");
        return Valid(clean) && !AbsolutePath.IsMatch(clean) ? clean : "作業場所";
    }
    public static bool Valid(string s) => s.Length is > 0 and <= 200 && s.Trim() == s && !s.Any(char.IsControl)
        && !s.StartsWith('/') && !s.Contains('\\') && !s.Contains("://") && !(s.Length >= 2 && s[1] == ':');
    void Parse(string source, JsonElement e, ref string place, long from, long now)
    {
        if (e.ValueKind != JsonValueKind.Object) return;
        var kind = S(e, "type"); var cwd = S(e, "cwd");
        e.TryGetProperty("payload", out var payload);
        if (cwd == "" && kind is "session_meta" or "turn_context") cwd = S(payload, "cwd");
        if (cwd != "") place = Place(cwd);
        if (place == "" || !DateTimeOffset.TryParse(S(e, "timestamp"), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var at)) return;
        long t = at.ToUnixTimeSeconds(); if (t < from || t >= now) return;
        var uuid = S(e, "uuid");
        var id = DeviceProfile.Hash(source + "|" + (uuid != "" ? uuid : place + "|" + S(e, "timestamp") + "|" + kind + "|" + S(payload, "type") + "|" + S(payload, "call_id")));
        if (profile.Rows("SELECT 1 FROM seen WHERE id=$p0", id).Count != 0) return;
        profile.Run("INSERT INTO seen VALUES($p0,$p1,$p2,$p3)", id, source, place, t);
        Span(source, place, t, t + 1);
        if (source == "codex" && kind == "response_item")
        {
            var type = S(payload, "type");
            if (type is "function_call" or "custom_tool_call") Tool(source, place, S(payload, "call_id"), S(payload, "name"), t, false);
            if (type is "function_call_output" or "custom_tool_call_output") Tool(source, place, S(payload, "call_id"), "", t, true);
        }
        if (source == "claude" && e.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.Object && m.TryGetProperty("content", out var c) && c.ValueKind == JsonValueKind.Array)
            foreach (var item in c.EnumerateArray())
            {
                if (S(item, "type") == "tool_use") Tool(source, place, S(item, "id"), S(item, "name"), t, false);
                if (S(item, "type") == "tool_result") Tool(source, place, S(item, "tool_use_id"), "", t, true);
            }
    }
    void Tool(string source, string p, string call, string name, long t, bool result)
    {
        var shortName = name.Split('.').Last().Split("__").Last();
        if (call == "" || shortName is "AskUserQuestion" or "ExitPlanMode" or "request_user_input" or "request_user_input_async" or "send_message_to_user_async") return;
        var key = DeviceProfile.Hash(source + "|" + p + "|" + call);
        if (!result) profile.Run("INSERT OR IGNORE INTO calls VALUES($p0,$p1,$p2)", key, p, t);
        else profile.Run("INSERT OR IGNORE INTO tool_results VALUES($p0,$p1)", key, t);
        var row = profile.Rows("SELECT t FROM calls WHERE id=$p0", key).FirstOrDefault();
        var completed = profile.Rows("SELECT t FROM tool_results WHERE id=$p0", key).FirstOrDefault();
        if (row == null || completed == null) return;
        var start = long.Parse(row[0]); var end = long.Parse(completed[0]); if (start < end) Span(source, p, start, end);
        profile.Run("DELETE FROM calls WHERE id=$p0", key);
        profile.Run("DELETE FROM tool_results WHERE id=$p0", key);
    }
    void Span(string src, string p, long s, long e)
    {
        var hit = profile.Rows("SELECT MIN(s),MAX(e) FROM spans WHERE source=$p0 AND place=$p1 AND s<=$p2 AND e>=$p3", src, p, e + 59, s - 59)[0];
        if (hit[0] != "")
        {
            profile.Run("DELETE FROM spans WHERE source=$p0 AND place=$p1 AND s<=$p2 AND e>=$p3", src, p, e + 59, s - 59);
            s = Math.Min(s, long.Parse(hit[0])); e = Math.Max(e, long.Parse(hit[1]));
        }
        profile.Run("INSERT INTO spans VALUES($p0,$p1,$p2,$p3)", src, p, s, e);
        changed = true;
    }
    public void Reset() { unchanged.Clear(); profile.Run("DELETE FROM cursors; DELETE FROM resolved_ranges WHERE file LIKE 'time-%'"); }
    public void Queue(long from)
    {
        if (profile.Get("device") == "") return;
        if (!changed && profile.Get("requeue") != "1") return;
        QueuePending(profile, from); changed = false;
    }
    internal static void QueuePending(DeviceProfile profile, long from)
    {
        using var tx = profile.Transaction(); var highest = long.Parse(profile.Get("highest"));
        var rows = profile.Rows("SELECT place,label,s,e,source FROM spans JOIN places ON place=k WHERE enabled>0 AND e>$p0 AND source IN (SELECT k FROM settings WHERE v='on') ORDER BY place,s", from);
        foreach (var a in MergeSources(rows))
        {
            var p = a[0]; long start = Math.Max(from, long.Parse(a[2])), end = long.Parse(a[3]);
            void Add(long s, long e)
            {
                while (s < e)
                {
                    long next = Math.Min(s + 86400, e);
                    profile.Run("INSERT INTO pending VALUES($p0,$p1,$p2,$p3,$p4,$p5,$p6)", ++highest, Guid.NewGuid().ToString("N"), s, next, a[1], p, a[4]); s = next;
                }
            }
            var saved = profile.Rows("SELECT s,e FROM delivered WHERE place=$p0 AND s<=$p1 AND e>=$p2 ORDER BY s", p, end, start);
            long cursor = start;
            foreach (var span in saved) { Add(cursor, Math.Min(end, long.Parse(span[0]))); cursor = Math.Max(cursor, long.Parse(span[1])); }
            Add(cursor, end);
            if (saved.Count == 1 && long.Parse(saved[0][0]) <= start && long.Parse(saved[0][1]) >= end) continue;
            profile.Run("DELETE FROM delivered WHERE place=$p0 AND s<=$p1 AND e>=$p2", p, end, start);
            profile.Run("INSERT INTO delivered VALUES($p0,$p1,$p2)", p, saved.Count == 0 ? start : Math.Min(start, long.Parse(saved[0][0])), Math.Max(end, cursor));
        }
        profile.Set("highest", highest.ToString()); profile.Set("requeue", ""); tx.Commit();
    }
    static IEnumerable<string[]> MergeSources(List<string[]> rows)
    {
        string[]? span = null;
        foreach (var row in rows)
        {
            if (span == null || row[0] != span[0] || long.Parse(row[2]) > long.Parse(span[3]) + 59)
            {
                if (span != null) yield return span;
                span = row; continue;
            }
            span[3] = Math.Max(long.Parse(span[3]), long.Parse(row[3])).ToString();
            if (span[4] != row[4]) span[4] = "claude|codex";
        }
        if (span != null) yield return span;
    }
}
