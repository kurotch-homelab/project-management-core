using System.Diagnostics;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;
using static ProjectManagement.Agent.Sync.ActivityCollector;

namespace ProjectManagement.Agent.Sync;

public sealed record ReportMaterial(string MaterialId, string Workspace, string At, string Kind, string Session, string Text);
public sealed class ReportMaterials(DeviceProfile profile, ActivityCollector collector, Func<SafeFileHandle, string> identify)
{
    readonly Dictionary<string, (long, long)> checkedFiles = [];
    public void Reset() { checkedFiles.Clear(); profile.Run("DELETE FROM material_cursors"); }
    static readonly TimeSpan MatchLimit = TimeSpan.FromMilliseconds(250);
    static readonly Regex Secrets = new("""
        -----BEGIN[^\r\n]*PRIVATE\sKEY-----[\s\S]*?(?:-----END[^\r\n]*PRIVATE\sKEY-----|\z)
        |(?:https?|ssh|ftp)://[^\s/@]+(?::[^\s/@]*)?@
        |(?:Bearer|Basic)\s+[^\s,;]+
        |["']?[\w.-]*(?:api[_-]?key|token|secret|passw(?:or)?d|credential)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)
        |(?:sk-[\w-]{12,}|gh[pousr]_[\w]+|github_pat_[\w]+|xox[baprs]-[\w-]+|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)
        """, RegexOptions.IgnorePatternWhitespace | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, MatchLimit);
    static readonly Regex Paths = new("""(?:[A-Za-z]:[\\/]|\\\\|(?<![\w:/])/)[^\r\n"'<>|]*""", RegexOptions.CultureInvariant, MatchLimit);
    public static string Clean(string text, string workspace)
    {
        try
        {
            var clean = Paths.Replace(Secrets.Replace(text, "[非表示]"), _ => workspace).Trim();
            return clean.EnumerateRunes().Count() <= 4000 ? clean :
                string.Concat(clean.EnumerateRunes().Take(3000)) + "\n［省略］\n" + string.Concat(clean.EnumerateRunes().TakeLast(900));
        }
        catch (RegexMatchTimeoutException) { return ""; }
    }
    static bool Synthetic(string text) => text.TrimStart().StartsWith('<') || text.StartsWith("# AGENTS.md", StringComparison.OrdinalIgnoreCase)
        || (text.StartsWith("You are working inside ", StringComparison.OrdinalIgnoreCase) &&
            text.Contains("dispatched worker", StringComparison.OrdinalIgnoreCase))
        || text.Contains("[Agent mail.", StringComparison.OrdinalIgnoreCase)
        || text.StartsWith("This session is being continued", StringComparison.OrdinalIgnoreCase)
        || text.Contains("<command-name>", StringComparison.OrdinalIgnoreCase)
        || text.Contains("<system-reminder>", StringComparison.OrdinalIgnoreCase);
    static bool Flag(JsonElement e, string key) => e.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.True;
    public static (string Kind, string Id, string Text)? Extract(string source, JsonElement e)
    {
        if (e.ValueKind != JsonValueKind.Object) return null;
        string kind, id, text;
        if (source == "claude")
        {
            if (Flag(e, "isSidechain") || Flag(e, "isMeta") || Flag(e, "isCompactSummary") || Flag(e, "isApiErrorMessage") ||
               e.TryGetProperty("origin", out _) || e.TryGetProperty("sourceToolAssistantUUID", out _) ||
               e.TryGetProperty("toolUseResult", out _) || e.TryGetProperty("sourceToolUseID", out _) || e.TryGetProperty("agentId", out _)) return null;
            if (!e.TryGetProperty("message", out var m) || m.ValueKind != JsonValueKind.Object || !m.TryGetProperty("content", out var c)) return null;
            kind = S(e, "type") switch { "user" when S(m, "role") == "user" => "request", "assistant" when S(m, "role") == "assistant" => "reply", _ => "" };
            if (kind == "") return null;
            id = S(e, "uuid"); if (id == "") return null;
            if (c.ValueKind == JsonValueKind.String) text = c.GetString()!;
            else if (c.ValueKind == JsonValueKind.Array)
            {
                // Never interpret a tool result, image or attachment as human prose.
                if (kind == "request" && c.EnumerateArray().Any(i => S(i, "type") != "text")) return null;
                if (kind == "reply" && (S(m, "stop_reason") == "tool_use" || c.EnumerateArray().Any(i => S(i, "type") == "tool_use"))) return null;
                text = string.Join("\n", c.EnumerateArray().Where(i => S(i, "type") == "text").Select(i => S(i, "text")));
            }
            else return null;
        }
        else
        {
            if (S(e, "type") != "event_msg" || !e.TryGetProperty("payload", out var p)) return null;
            kind = S(p, "type") switch { "user_message" => "request", "agent_message" when S(p, "phase") == "final_answer" => "reply", _ => "" };
            if (kind == "") return null;
            text = S(p, "message"); id = S(p, "message_id");
            if (id == "") id = DeviceProfile.Hash(S(e, "timestamp") + "|" + text);
        }
        return string.IsNullOrWhiteSpace(text) || Synthetic(text) ? null : (kind, DeviceProfile.Hash(source + "|" + id + "|" + kind), text);
    }
    async Task Deliver(List<ReportMaterial> items, CancellationToken token)
    {
        if (items.Count == 0) return;
        var deviceId = profile.Get("device"); var body = new { protocolVersion = 2, deviceId, items };
        if (JsonSerializer.SerializeToUtf8Bytes(body, JsonSerializerOptions.Web).Length > 510 * 1024)
        {
            var middle = items.Count / 2; await Deliver(items[..middle], token); await Deliver(items[middle..], token); return;
        }
        using var response = await profile.Post("v1/device-materials", body, token); response.EnsureSuccessStatusCode();
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStreamAsync(token)); var r = doc.RootElement;
        var ids = r.GetProperty("accepted").EnumerateArray().Select(v => v.GetString()).ToHashSet();
        if (r.GetProperty("protocolVersion").GetInt32() != 2 || S(r, "deviceId") != deviceId || !ids.SetEquals(items.Select(i => i.MaterialId))) throw new InvalidDataException();
        using var tx = profile.Transaction();
        foreach (var id in ids) profile.Run("INSERT OR IGNORE INTO material_receipts VALUES($p0)", id!);
        tx.Commit();
    }
    public async Task Scan(string source, string root, long from, long now, CancellationToken token)
    {
        var labels = profile.Rows("SELECT k,label FROM places WHERE enabled=2").ToDictionary(a => a[0], a => a[1]);
        if (labels.Count == 0 || !Directory.Exists(root)) return;
        foreach (var path in Directory.EnumerateFiles(root, source == "claude" ? "*.jsonl" : "rollout-*.jsonl", Options))
        {
            if (Path.GetDirectoryName(path)!.Split(Path.DirectorySeparatorChar).Contains("subagents")) continue;
            try
            {
                var info = new FileInfo(path); var mark = (info.Length, info.LastWriteTimeUtc.Ticks);
                if (checkedFiles.TryGetValue(path, out var cached) && cached == mark) continue;
                using var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                var file = DeviceProfile.Hash(source + identify(input.SafeFileHandle));
                var old = profile.Rows("SELECT n,place,session,stamp FROM material_cursors WHERE id=$p0", file).FirstOrDefault();
                long n = old == null ? 0 : long.Parse(old[0]); string place = old?[1] ?? "", session = old?[2] ?? "";
                if (n > input.Length || old != null && Stamp(input, n) != old[3]) { n = 0; place = session = ""; }
                if (input.Length == n) { checkedFiles[path] = mark; continue; }
                input.Position = n;
                List<ReportMaterial> batch = [];
                foreach (var line in Lines(input, token))
                {
                    n = line.End;
                    try
                    {
                        using var doc = JsonDocument.Parse(line.Bytes); var e = doc.RootElement; if (e.ValueKind != JsonValueKind.Object) continue;
                        var cwd = S(e, "cwd"); var sid = S(e, "sessionId");
                        if (source == "codex" && e.TryGetProperty("payload", out var p))
                        {
                            if (S(e, "type") == "session_meta")
                            {
                                if (p.TryGetProperty("source", out var origin) && (origin.ValueKind == JsonValueKind.Object || S(p, "source") == "subagent")) { session = "subagent"; continue; }
                                sid = S(p, "id");
                            }
                            if (S(e, "type") is "session_meta" or "turn_context") cwd = S(p, "cwd");
                        }
                        if (sid != "") session = DeviceProfile.Hash(sid);
                        if (cwd != "") place = collector.Place(cwd);
                        if (session is "" or "subagent" || !labels.TryGetValue(place, out var label) || !DateTimeOffset.TryParse(S(e, "timestamp"), out var at)
                            || at.ToUnixTimeSeconds() < from || at.ToUnixTimeSeconds() > now) continue;
                        var item = Extract(source, e);
                        if (item == null || profile.Rows("SELECT 1 FROM material_receipts WHERE id=$p0", item.Value.Id).Count > 0) continue;
                        var text = Clean(item.Value.Text, label); if (text == "") continue;
                        batch.Add(new(item.Value.Id, label, at.UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ssZ"), item.Value.Kind, session, text));
                        if (batch.Count == 100) break;
                    }
                    catch (JsonException) { }
                }
                await Deliver(batch.DistinctBy(i => i.MaterialId).ToList(), token);
                profile.Run("INSERT OR REPLACE INTO material_cursors VALUES($p0,$p1,$p2,$p3,$p4)", file, n, place, session, Stamp(input, n));
                if (batch.Count < 100) checkedFiles[path] = mark;
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
    public async Task Commits(long from, CancellationToken token)
    {
        foreach (var row in profile.Rows("SELECT label,k FROM places WHERE enabled=2"))
        {
            var k = row[1];
            var saved = await profile.ApprovedFolder(k, token);
            var candidates = collector.Resolved.Where(p => p.Value == k).Select(p => p.Key).Append(saved).Distinct();
            string? repo = null, cwd = null;
            foreach (var candidate in candidates)
            {
                if (candidate == null || !Directory.Exists(candidate)) continue;
                var current = ActivityCollector.WorkspaceName(candidate);
                if (current == null || !current.Contains('/') || DeviceProfile.Hash("repo:" + current) != k) continue;
                repo = current; cwd = candidate; break;
            }
            if (repo == null || cwd == null) continue;
            if (saved != cwd) await profile.SaveFolder(k, cwd, token);
            var email = (await Git(cwd, ["config", "--get", "user.email"], token)).Trim();
            if (email.Length == 0) continue;
            var head = (await Git(cwd, ["rev-parse", "HEAD"], token)).Trim();
            var cursor = "commits-" + k;
            var revision = DeviceProfile.Hash(head + "|" + await Git(cwd, ["for-each-ref", "--format=%(objectname)", "refs/heads"], token) + "|" + from);
            if (head.Length == 0 || profile.Get(cursor) == revision) continue;
            var since = DateTimeOffset.FromUnixTimeSeconds(from).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ssZ");
            var fields = (await Git(cwd, ["log", "--branches", "HEAD", "--no-show-signature", "--since=" + since, "--format=%H%x00%ae%x00%at%x00%s%x00"], token)).Split('\0');
            List<ReportMaterial> batch = [];
            for (int i = 0; i + 3 < fields.Length; i += 4)
            {
                if (!string.Equals(fields[i + 1], email, StringComparison.OrdinalIgnoreCase) || !long.TryParse(fields[i + 2], out var t) || t < from) continue;
                var id = DeviceProfile.Hash(repo + "|" + fields[i].Trim()); if (profile.Rows("SELECT 1 FROM material_receipts WHERE id=$p0", id).Count > 0) continue;
                var text = Clean(fields[i + 3], row[0]); if (text.Length == 0) continue;
                batch.Add(new(id, row[0], DateTimeOffset.FromUnixTimeSeconds(t).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ssZ"), "commit", DeviceProfile.Hash(repo), text));
                if (batch.Count == 100) { await Deliver(batch, token); batch.Clear(); }
            }
            await Deliver(batch, token); profile.Set(cursor, revision);
        }
    }
    static async Task<string> Git(string cwd, string[] args, CancellationToken token)
    {
        var start = new ProcessStartInfo("git") { WorkingDirectory = cwd, CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
        foreach (var a in args) start.ArgumentList.Add(a);
        using var p = Process.Start(start) ?? throw new IOException();
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(token); limit.CancelAfter(TimeSpan.FromSeconds(20));
        try
        {
            var output = p.StandardOutput.ReadToEndAsync(limit.Token); var errors = p.StandardError.ReadToEndAsync(limit.Token);
            await p.WaitForExitAsync(limit.Token); await errors; return p.ExitCode == 0 ? await output : "";
        }
        finally { if (!p.HasExited) p.Kill(true); }
    }
}
