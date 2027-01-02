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
    public string DeferredMessage => collector.DeferredMessage;
    readonly Dictionary<string, (long, long)> checkedFiles = [];
    public void Reset() { checkedFiles.Clear(); profile.Run("DELETE FROM material_cursors; DELETE FROM resolved_ranges WHERE file LIKE 'material-%'"); }
    static readonly TimeSpan MatchLimit = TimeSpan.FromMilliseconds(250);
    static readonly (Regex Pattern, string? Replacement)[] Redactions =
    [
        (new("""-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript, MatchLimit), "[伏せ字]"),
        (new("""(?:^[A-Za-z0-9+/=]{8,100}\n)*-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.Multiline, MatchLimit), "[伏せ字]"),
        (new("""(:\/\/)[^\s/@]{1,500}@""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript, MatchLimit), "$1[伏せ字]@"),
        (new("""\b((?:proxy-)?authorization|(?:set-)?cookie)(["']?\s{0,4}[:=])[^\n]+""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.IgnoreCase, MatchLimit), "$1$2 [伏せ字]"),
        (new("""\b(basic)\s{1,4}(?=[A-Za-z0-9._~+/=-]{20}|[A-Za-z._~+/-]{0,20}[0-9=])[A-Za-z0-9._~+/=-]{8,}""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.IgnoreCase, MatchLimit), "$1 [伏せ字]"),
        (new("""\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript, MatchLimit), "[伏せ字]"),
        (new("""\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[a-z]-[\w-]{10,}|xapp-[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,}|ya29\.[\w-]{20,}|sk-[\w-]{16,}|[srp]k_(?:live|test)_\w{10,}|npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{20,}|pypi-[\w-]{20,}|whsec_[\w+/=]{16,}|SG\.[\w-]{16,}\.[\w-]{16,}|do[opr]_v1_[a-f0-9]{40,})""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript, MatchLimit), "[伏せ字]"),
        (new("""(hooks\.slack\.com\/(?:services|workflows)\/)[^\s"'<>)]+""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.IgnoreCase, MatchLimit), "$1[伏せ字]"),
        (new("""(--[a-z-]{0,30}(?:password|passwd|secret|token|api-?key)[ =])\S+""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.IgnoreCase, MatchLimit), "$1[伏せ字]"),
        (new("""(?<![\w.-])(?!(?:max_tokens|tokenCount)\b)([\w.-]{0,60}(?:password|passwd|passphrase|pwd|secret|token|credential|(?:api|access|private|account|signing|encryption)[_-]?key)[\w-]{0,40}["']?[ \t]{0,8}(?:=>|=|:(?=[ \t]{0,8}["']?[!-~]{4}))[ \t]{0,8})(?!\[伏せ字\])(?:"[^"\n]*"|'[^'\n]*'|[^\s,;"'）)]+)""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.IgnoreCase, MatchLimit), "$1[伏せ字]"),
        (new("""((?:パスワード|暗証番号|秘密鍵|トークン|シークレット|APIキー)\s{0,4}(?:は|[:：=＝])\s{0,4})[!-~]{4,}""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript, MatchLimit), "$1[伏せ字]"),
        (new("""(\b(?:DB_PASS|Ocp-Apim-Subscription-Key)[ \t]*[:=][ \t]*|[?&]sig=)(?!\[伏せ字\])(?:"[^"\n]*"|'[^'\n]*'|[^\s&;,]+)""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.IgnoreCase, MatchLimit), "$1[伏せ字]"),
        (new("""(\bcurl[ \t]+-u[ \t]+|\bmysql[ \t]+-p(?=[^\s-]))(?!\[伏せ字\])[^\s;,]+""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.IgnoreCase, MatchLimit), "$1[伏せ字]"),
        (new("""(\bpassword[ \t]+is[ \t]+)(?!\[伏せ字\])[!-~]+""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.IgnoreCase, MatchLimit), "$1[伏せ字]"),
        (new("""((?:パスワード|暗証番号)「)[^」\n]+""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.IgnoreCase, MatchLimit), "$1[伏せ字]"),
        (new("""((?:パスワード|暗証番号)を[ \t]*)[!-~]+(?=[ \t]*に変更)""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.IgnoreCase, MatchLimit), "$1[伏せ字]"),
        (new("""\b(bearer)[\s\u3000]{1,4}(?=[A-Za-z]+-[A-Za-z]+|[A-Za-z0-9._~+/=-]{20}|[A-Za-z._~+/-]{0,20}[0-9=])[A-Za-z0-9._~+/=-]{8,}""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.IgnoreCase, MatchLimit), "$1 [伏せ字]"),
        (new("""\bfile:\/{2,3}[^\s"'<>]+""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.IgnoreCase, MatchLimit), null),
        (new("""(?<![A-Za-z0-9])[A-Za-z]:(?:\\{1,2}|\/)(?![\\/])(?:[^\\/\n"'<>|:*?]{1,100}(?:\\{1,2}|\/)){0,40}[^\s\\/"'<>|:*?、。）)\]`]*""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript, MatchLimit), null),
        (new("""\\\\[^\s\\"'<>|]{1,100}\\[^\s"'<>|、。）)\]`]+""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript, MatchLimit), null),
    ];
    static readonly Regex PosixOrRoute = new("""\b(?:https?:\/\/|(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)[ \t]+\/)[^\s\u3000"'<>]*|(?<![A-Za-z0-9_.~\/-])(\/(?!\/)(?:(?:[a-z]\/)?(?:Users|home)\/[^\/\r\n"'<>、。）]{1,100}\/)?[^\s\u3000"'<>|、。）」)\]\x60]*)""", RegexOptions.CultureInvariant | RegexOptions.ECMAScript | RegexOptions.IgnoreCase, MatchLimit);
    static readonly Regex KnownRoot = new("""^\/(?:[a-z]\/)?(?:Users|home|root|mnt|media|var|tmp|private|Volumes|opt|etc|usr|srv|data|Applications|workspaces?)\/""", RegexOptions.CultureInvariant, MatchLimit);
    const int InputLimit = 8192;
    static string Bounded(string text) => text.Length <= InputLimit ? text :
        text[..(char.IsHighSurrogate(text[InputLimit - 1]) ? InputLimit - 1 : InputLimit)] + "\n［省略］";
    public static string Clean(string text, string workspace)
    {
        string Redact(string value)
        {
            foreach (var (pattern, replacement) in Redactions)
                value = replacement == null ? pattern.Replace(value, _ => workspace) : pattern.Replace(value, replacement);
            return PosixOrRoute.Replace(value, m =>
            {
                if (!m.Groups[1].Success) return m.Value;
                var path = m.Groups[1].Value;
                if (Regex.IsMatch(path, @"^/(?:api|v\d+)(?:/|$)", RegexOptions.IgnoreCase)) return path;
                return KnownRoot.IsMatch(path) || path.Count(c => c == '/') >= 3 || Regex.IsMatch(path, @"\.\w{1,12}$") ? workspace : path;
            });
        }
        try
        {
            var clean = Redact(Bounded(text)).Trim();
            if (clean.EnumerateRunes().Count() <= 4000) return clean;
            return Redact(string.Concat(clean.EnumerateRunes().Take(3980)) + "\n［省略］");
        }
        catch (RegexMatchTimeoutException) { return ""; }
    }
    static readonly Regex Envelope = new(@"^[ \t]*<(?<name>bash-(?:input|stdout|stderr)|user-prompt-submit-hook|task-notification|system-reminder|(?:local-command-|command-|guardian_)[\w-]+|environment_context|permissions instructions|skills_instructions|INSTRUCTIONS|turn_aborted|subagent_notification)(?=[\s>])[^>\n]*>", RegexOptions.Multiline | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, MatchLimit);
    static readonly Regex AutomaticHeading = new(@"^[ \t]*(?:# AGENTS\.md\b|\[Request interrupted by user|──── From:|\[Agent mail\.|This session is being continued\b|You are working inside [^\n]*dispatched worker)", RegexOptions.Multiline | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, MatchLimit);
    static string HumanText(string input)
    {
        var text = Bounded(input);
        var kept = new StringBuilder();
        while (Envelope.Match(text) is { Success: true } match)
        {
            kept.Append(text.AsSpan(0, match.Index));
            var name = match.Groups["name"].Value;
            var close = "</" + name + ">";
            var cursor = match.Index + match.Length;
            var depth = 1;
            while (depth > 0)
            {
                var end = text.IndexOf(close, cursor, StringComparison.OrdinalIgnoreCase);
                if (end < 0) { cursor = text.Length; break; }
                var nested = Envelope.Match(text, cursor);
                if (nested.Success && nested.Index < end)
                {
                    if (nested.Groups["name"].Value.Equals(name, StringComparison.OrdinalIgnoreCase)) depth++;
                    cursor = nested.Index + nested.Length;
                }
                else { depth--; cursor = end + close.Length; }
            }
            text = text[cursor..];
        }
        kept.Append(text);
        var result = kept.ToString();
        var heading = AutomaticHeading.Match(result);
        return (heading.Success ? result[..heading.Index] : result).Trim();
    }
    static string JoinHuman(IEnumerable<string> blocks)
    {
        var result = new StringBuilder();
        foreach (var block in blocks)
        {
            var value = HumanText(block);
            if (value.Length == 0) continue;
            if (result.Length > 0) result.Append('\n');
            result.Append(value);
            if (result.Length >= InputLimit) break;
        }
        return Bounded(result.ToString());
    }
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
            if (c.ValueKind == JsonValueKind.String) text = HumanText(c.GetString()!);
            else if (c.ValueKind == JsonValueKind.Array)
            {
                // Never interpret a tool result, image or attachment as human prose.
                if (kind == "request" && c.EnumerateArray().Any(i => S(i, "type") is not ("text" or "image"))) return null;
                if (kind == "reply" && (S(m, "stop_reason") == "tool_use" || c.EnumerateArray().Any(i => S(i, "type") == "tool_use"))) return null;
                text = JoinHuman(c.EnumerateArray().Where(i => S(i, "type") == "text").Select(i => S(i, "text")));
            }
            else return null;
        }
        else
        {
            if (S(e, "type") != "event_msg" || !e.TryGetProperty("payload", out var p)) return null;
            if (S(p, "type") == "item_completed" && p.TryGetProperty("item", out var item))
            {
                kind = S(item, "type") switch { "UserMessage" => "request", "AgentMessage" when S(item, "phase") is "" or "final_answer" => "reply", _ => "" };
                if (kind == "" || !item.TryGetProperty("content", out var content) || content.ValueKind != JsonValueKind.Array) return null;
                var parts = content.EnumerateArray().Where(b => S(b, "type") is "text" or "Text").Select(b => S(b, "text"));
                using var iterator = parts.GetEnumerator();
                if (!iterator.MoveNext()) return null;
                var first = Bounded(iterator.Current);
                if (first.StartsWith("The following is", StringComparison.Ordinal) &&
                    new[] { "approval", "review", "agent" }.All(word => first.Contains(word, StringComparison.OrdinalIgnoreCase)) &&
                    iterator.MoveNext()) return null;
                text = JoinHuman(parts);
                id = S(item, "id");
            }
            else
            {
                kind = S(p, "type") switch { "user_message" => "request", "agent_message" when S(p, "phase") == "final_answer" => "reply", _ => "" };
                if (kind == "") return null;
                text = HumanText(S(p, "message")); id = S(p, "message_id");
            }
            if (id == "") id = DeviceProfile.Hash(S(e, "timestamp") + "|" + text);
        }
        return string.IsNullOrWhiteSpace(text) ? null : (kind, DeviceProfile.Hash(source + "|" + id + "|" + kind), text);
    }
    string Canonical(string session, JsonElement e, (string Kind, string Id, string Text) item, long at)
    {
        // Pair the two wire representations once. Identical requests on different turns remain separate.
        var existing = profile.Rows("SELECT canonical FROM material_forms WHERE id=$p0", item.Id);
        if (existing.Count != 0) return existing[0][0];
        var form = S(e.GetProperty("payload"), "type") == "item_completed" ? "item" : "legacy";
        var turn = S(e.GetProperty("payload"), "turn_id");
        if (turn.Length > 0) turn = DeviceProfile.Hash(turn);
        var digest = DeviceProfile.Hash(item.Text);
        using var tx = profile.Transaction();
        var other = profile.Rows("SELECT id FROM material_forms WHERE session=$p0 AND kind=$p1 AND digest=$p2 AND form!=$p3 AND paired=0 AND ((turn=$p7 AND $p7!='') OR ((turn='' OR $p7='') AND t BETWEEN $p4 AND $p5)) ORDER BY abs(t-$p6) LIMIT 1", session, item.Kind, digest, form, at - 2, at + 2, at, turn).FirstOrDefault();
        var canonical = other?[0] ?? item.Id;
        profile.Run("INSERT INTO material_forms VALUES($p0,$p1,$p2,$p3,$p4,$p5,$p6,$p7,$p8)", session, item.Kind, digest, form, item.Id, at, other == null ? 0 : 1, turn, canonical);
        if (other != null) profile.Run("UPDATE material_forms SET paired=1 WHERE id=$p0", other[0]);
        tx.Commit(); return canonical;
    }
    void CheckVersion()
    {
        if (profile.Get("materialUpdate") == "1") throw new HttpRequestException("Update required", null, System.Net.HttpStatusCode.UnprocessableEntity);
    }
    async Task Deliver(List<ReportMaterial> items, CancellationToken token)
    {
        if (items.Count == 0) return;
        var deviceId = profile.Get("device"); var body = new { protocolVersion = 2, deviceId, items };
        if (JsonSerializer.SerializeToUtf8Bytes(body, JsonSerializerOptions.Web).Length > 510 * 1024)
        {
            var middle = items.Count / 2; await Deliver(items[..middle], token); await Deliver(items[middle..], token); return;
        }
        using var response = await profile.Post("v1/device-materials", body, token);
        if ((int)response.StatusCode == 422) profile.Set("materialUpdate", "1");
        if ((int)response.StatusCode is 400 or 413)
        {
            if (items.Count == 1) profile.Run("INSERT OR IGNORE INTO material_rejected VALUES($p0)", items[0].MaterialId);
            else { int half = items.Count / 2; await Deliver(items[..half], token); await Deliver(items[half..], token); }
            return;
        }
        response.EnsureSuccessStatusCode();
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStreamAsync(token)); var r = doc.RootElement;
        var ids = r.GetProperty("accepted").EnumerateArray().Select(v => v.GetString()).ToHashSet();
        if (r.GetProperty("protocolVersion").GetInt32() != 2 || S(r, "deviceId") != deviceId || !ids.SetEquals(items.Select(i => i.MaterialId))) throw new InvalidDataException();
        using var tx = profile.Transaction();
        foreach (var id in ids) profile.Run("INSERT OR IGNORE INTO material_receipts VALUES($p0)", id!);
        tx.Commit();
    }
    public async Task Scan(string source, string root, long from, long now, CancellationToken token)
    {
        CheckVersion();
        collector.RetryWorkspaces();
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
                if (n > input.Length || old != null && Stamp(input, n) != old[3]) { n = 0; place = session = ""; profile.Run("DELETE FROM resolved_ranges WHERE file=$p0", "material-" + file); }
                if (input.Length == n) { checkedFiles[path] = mark; continue; }
                input.Position = n;
                long? deferred = null; string savedPlace = "", savedSession = "";
                List<ReportMaterial> batch = [];
                var ranges = new DeferredLines(profile, "material-" + file);
                foreach (var line in ranges.Read(input, token))
                {
                    var before = n; var previousPlace = place; var previousSession = session; n = line.End;
                    try
                    {
                        if (line.Skip is { } skip) { place = skip.Place; session = skip.Session; continue; }
                        using var doc = JsonDocument.Parse(line.Bytes); var e = doc.RootElement; if (e.ValueKind != JsonValueKind.Object) continue;
                        if (DateTimeOffset.TryParse(S(e, "timestamp"), System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.RoundtripKind, out var clock) && clock.ToUnixTimeSeconds() > now) { n = before; break; }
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
                        if (session is "" or "subagent" || !labels.TryGetValue(place, out var label) || !DateTimeOffset.TryParse(S(e, "timestamp"), System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.RoundtripKind, out var at)
                            || at.ToUnixTimeSeconds() < from || at.ToUnixTimeSeconds() > now) continue;
                        var item = Extract(source, e);
                        if (item == null) continue;
                        var materialId = source == "codex" ? Canonical(session, e, item.Value, at.ToUnixTimeSeconds()) : item.Value.Id;
                        if (profile.Rows("SELECT 1 FROM material_receipts WHERE id=$p0 UNION SELECT 1 FROM material_rejected WHERE id=$p0", materialId).Count > 0) continue;
                        var text = Clean(item.Value.Text, label); if (text == "") continue;
                        batch.Add(new(materialId, label, at.UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ssZ", System.Globalization.CultureInfo.InvariantCulture), item.Value.Kind, session, text));
                        if (batch.Count == 100) break;
                    }
                    catch (WorkspaceUnavailable) { if (deferred == null) { deferred = before; savedPlace = previousPlace; savedSession = previousSession; } place = ""; }
                    catch (JsonException) { }
                    finally { if (deferred != null && n == line.End && place.Length > 0) ranges.Complete(before, n, place, session); }
                }
                await Deliver(batch.DistinctBy(i => i.MaterialId).ToList(), token);
                if (deferred is long pending) { n = pending; place = savedPlace; session = savedSession; }
                using var checkpoint = profile.Transaction(); ranges.Save(input, n);
                profile.Run("INSERT OR REPLACE INTO material_cursors VALUES($p0,$p1,$p2,$p3,$p4)", file, n, place, session, Stamp(input, n));
                checkpoint.Commit();
                if (n == mark.Length) checkedFiles[path] = mark;
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
    public async Task Commits(long from, CancellationToken token)
    {
        CheckVersion();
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
                if (current == null) continue;
                var key = current.Contains('/') ? DeviceProfile.Hash("repo:" + current) : DeviceProfile.Hash("folder:" + ActivityCollector.FolderRoot(candidate));
                if (key != k) continue;
                repo = current; cwd = candidate; break;
            }
            if (repo == null || cwd == null) continue;
            if (!IsGitFolder(cwd)) continue;
            if (saved != cwd) await profile.SaveFolder(k, cwd, token);
            var email = (await Git(cwd, ["config", "--get", "user.email"], token)).Trim();
            if (email.Length == 0) continue;
            var head = (await Git(cwd, ["rev-parse", "HEAD"], token)).Trim();
            var cursor = "commits-" + k;
            var revision = DeviceProfile.Hash(head + "|" + await Git(cwd, ["for-each-ref", "--format=%(objectname)", "refs/heads"], token) + "|" + from);
            if (head.Length == 0 || profile.Get(cursor) == revision) continue;
            var since = DateTimeOffset.FromUnixTimeSeconds(from).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ssZ", System.Globalization.CultureInfo.InvariantCulture);
            var fields = (await Git(cwd, ["log", "--branches", "HEAD", "--no-show-signature", "--since=" + since, "--format=%H%x00%ae%x00%at%x00%s%x00"], token)).Split('\0');
            List<ReportMaterial> batch = [];
            for (int i = 0; i + 3 < fields.Length; i += 4)
            {
                if (!string.Equals(fields[i + 1], email, StringComparison.OrdinalIgnoreCase) || !long.TryParse(fields[i + 2], out var t) || t < from) continue;
                var id = DeviceProfile.Hash(repo + "|" + fields[i].Trim()); if (profile.Rows("SELECT 1 FROM material_receipts WHERE id=$p0 UNION SELECT 1 FROM material_rejected WHERE id=$p0", id).Count > 0) continue;
                var text = Clean(fields[i + 3], row[0]); if (text.Length == 0) continue;
                batch.Add(new(id, row[0], DateTimeOffset.FromUnixTimeSeconds(t).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ssZ", System.Globalization.CultureInfo.InvariantCulture), "commit", DeviceProfile.Hash(repo), text));
                if (batch.Count == 100) { await Deliver(batch, token); batch.Clear(); }
            }
            await Deliver(batch, token); profile.Set(cursor, revision);
        }
    }
    static bool IsGitFolder(string cwd)
    {
        for (var dir = new DirectoryInfo(cwd); dir != null; dir = dir.Parent) if (Path.Exists(Path.Combine(dir.FullName, ".git"))) return true;
        return false;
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
