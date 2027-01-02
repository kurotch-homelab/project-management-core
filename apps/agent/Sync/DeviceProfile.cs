using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using System.Net;
using System.Reflection;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Sync;

public sealed class ReceiptWait(DateTimeOffset after) : IOException("受領位置を再確認しました。再送を待っています。")
{ public DateTimeOffset After { get; } = after; }
public sealed class RetryLater(DateTimeOffset after) : HttpRequestException("Rate limited", null, HttpStatusCode.TooManyRequests)
{ public DateTimeOffset After { get; } = after; }

// One profile per HTTPS origin. Queue positions and approvals belong to the device on that origin.
public sealed class DeviceProfile : IDisposable
{
    static readonly Regex DrivePath = new(@"^[A-Za-z]/", RegexOptions.NonBacktracking);
    readonly SqliteConnection db;
    readonly HttpClient client;
    readonly IDeviceCredentialStore vault;
    public static string Version => typeof(DeviceProfile).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "開発版";
    public long SuccessfulRequests { get; private set; }
    public Uri Origin { get; }
    public static string Hash(string value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    public static Uri ParseOrigin(string value)
    {
        var uri = new Uri(value.Trim(), UriKind.Absolute);
        if (uri.Scheme != "https" || uri.UserInfo.Length != 0 || uri.AbsolutePath != "/" ||
            uri.Query.Length != 0 || uri.Fragment.Length != 0) throw new FormatException("HTTPS のオリジンを指定してください。");
        return uri;
    }
    public DeviceProfile(string directory, Uri origin, HttpClient client, IDeviceCredentialStore vault, string? appVersion = null)
    {
        Origin = ParseOrigin(origin.AbsoluteUri);
        this.client = client;
        this.vault = vault;
        Directory.CreateDirectory(directory);
        db = new(new SqliteConnectionStringBuilder { DataSource = Path.Combine(directory, Hash(Origin.AbsoluteUri) + ".db"), Pooling = false }.ToString());
        db.Open();
        Run("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS places(k TEXT PRIMARY KEY, label TEXT NOT NULL, enabled INTEGER DEFAULT 0);
            CREATE TABLE IF NOT EXISTS reviewed(place TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS previous_permission(place TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY,source TEXT,place TEXT,t INTEGER);
            CREATE INDEX IF NOT EXISTS timeline ON seen(source,place,t);
            CREATE INDEX IF NOT EXISTS observations_per_place ON seen(place);
            CREATE TABLE IF NOT EXISTS spans(source TEXT,place TEXT,s INTEGER,e INTEGER,PRIMARY KEY(source,place,s));
            CREATE TABLE IF NOT EXISTS pending(position INTEGER PRIMARY KEY,eventId TEXT,s INTEGER,e INTEGER,workspace TEXT,place TEXT,source TEXT);
            CREATE TABLE IF NOT EXISTS delivered(place TEXT,s INTEGER,e INTEGER,PRIMARY KEY(place,s));
            CREATE TABLE IF NOT EXISTS transmissions(position INTEGER,eventId TEXT,place TEXT,s INTEGER,e INTEGER,PRIMARY KEY(position,eventId));
            CREATE TABLE IF NOT EXISTS received(position INTEGER PRIMARY KEY,place TEXT,s INTEGER,e INTEGER);
            CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY,place TEXT,t INTEGER);
            CREATE TABLE IF NOT EXISTS tool_results(id TEXT PRIMARY KEY,t INTEGER);
            CREATE TABLE IF NOT EXISTS cursors(id TEXT PRIMARY KEY,n INTEGER,cwd TEXT,stamp TEXT);
            CREATE TABLE IF NOT EXISTS material_cursors(id TEXT PRIMARY KEY,n INTEGER,place TEXT,session TEXT,stamp TEXT);
            CREATE TABLE IF NOT EXISTS resolved_ranges(file TEXT,start INTEGER,end INTEGER,place TEXT,session TEXT,stamp TEXT,PRIMARY KEY(file,start));
            CREATE TABLE IF NOT EXISTS material_forms(session TEXT, kind TEXT, digest TEXT, form TEXT, id TEXT PRIMARY KEY, t INTEGER, paired INTEGER DEFAULT 0,turn TEXT,canonical TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS matching_forms ON material_forms(session,kind,digest,form,t);
            CREATE TABLE IF NOT EXISTS material_rejected(id TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS material_receipts(id TEXT PRIMARY KEY);
            """);
        if (Rows("SELECT 1 FROM sqlite_master WHERE type='table' AND name='uncertain'").Count > 0)
        {
            using var migration = Transaction();
            Run("INSERT OR IGNORE INTO transmissions SELECT position,'',place,s,e FROM uncertain; DROP TABLE uncertain;");
            migration.Commit();
        }
        appVersion ??= Version;
        if (Get("materialVersion") != appVersion)
        {
            using var upgrade = Transaction();
            if (Rows("SELECT 1 FROM material_rejected LIMIT 1").Count > 0)
                Run("DELETE FROM material_rejected; DELETE FROM material_cursors; DELETE FROM resolved_ranges WHERE file LIKE 'material-%'; DELETE FROM settings WHERE k LIKE 'commits-%'");
            Set("materialVersion", appVersion);
            Set("materialUpdate", "");
            upgrade.Commit();
        }
        if (Get("readerRevision") != "2")
        {
            using var tx = Transaction();
            Run("DELETE FROM cursors; DELETE FROM material_cursors");
            if (Get("device") != "" && Rows("SELECT 1 FROM pending LIMIT 1").Count > 0) Set("reconcile", "1");
            foreach (var row in Rows("SELECT k,label FROM places"))
            {
                var safe = ActivityCollector.SafeLabel(row[1]);
                // Earlier versions could interpret a drive letter as an SSH hostname.
                if (DrivePath.IsMatch(row[1])) safe = "作業場所";
                if (safe != row[1]) { Run("UPDATE places SET label=$p0,enabled=0 WHERE k=$p1", safe, row[0]); Set("reconcile", "1"); }
            }
            Set("readerRevision", "2"); tx.Commit();
        }
    }
    SqliteCommand Command(string sql, params object[] args)
    {
        var cmd = db.CreateCommand(); cmd.CommandText = sql;
        for (int i = 0; i < args.Length; i++) cmd.Parameters.AddWithValue("$p" + i, args[i]);
        return cmd;
    }
    public void Run(string sql, params object[] args) { using var cmd = Command(sql, args); cmd.ExecuteNonQuery(); }
    public List<string[]> Rows(string sql, params object[] args)
    {
        using var cmd = Command(sql, args); using var reader = cmd.ExecuteReader(); List<string[]> result = [];
        while (reader.Read()) result.Add(Enumerable.Range(0, reader.FieldCount).Select(i => reader.IsDBNull(i) ? "" : reader.GetValue(i).ToString()!).ToArray());
        return result;
    }
    public string Get(string key) => Rows("SELECT v FROM settings WHERE k=$p0", key).FirstOrDefault()?[0] ?? "";
    public void Set(string key, string value) => Run("INSERT OR REPLACE INTO settings VALUES($p0,$p1)", key, value);
    public SqliteTransaction Transaction() => db.BeginTransaction();
    public void Dispose() => db.Dispose();
    string FolderAccount(string place) => "repo-" + Hash(Origin.AbsoluteUri + "|" + Get("device") + "|" + place);
    public ValueTask<string?> ApprovedFolder(string place, CancellationToken token) => vault.ReadAsync(FolderAccount(place), token);
    public ValueTask SaveFolder(string place, string path, CancellationToken token) => vault.SaveAsync(FolderAccount(place), path, token);
    public ValueTask ForgetFolder(string place, CancellationToken token) => vault.DeleteAsync(FolderAccount(place), token);
    public async Task Register(string code, string name, CancellationToken token)
    {
        name = name.Trim(); if (name.Length is < 1 or > 60) throw new ArgumentException("端末名は1〜60文字です。",nameof(name));
        code = string.Concat(code.Where(c => c != '-' && !char.IsWhiteSpace(c))).ToUpperInvariant().Replace('O', '0').Replace('I', '1').Replace('L', '1');
        if (code.Length != 20 || code.Any(c => !"0123456789ABCDEFGHJKMNPQRSTVWXYZ".Contains(c))) throw new ArgumentException("Web で発行した20文字の登録コードを入力してください。",nameof(code));
        var account = "pair-" + Hash(Origin.AbsoluteUri + code);
        var secret = await vault.ReadAsync(account, token);
        if (secret == null)
        {
            secret = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)).TrimEnd('=').Replace('+', '-').Replace('/', '_');
            await vault.SaveAsync(account, secret, token);
        }
        var wireCode = string.Join("-", Enumerable.Range(0, 5).Select(i => code.Substring(i * 4, 4)));
        using var response = await client.PostAsJsonAsync(new Uri(Origin, "v1/device-registrations"),
            new { protocolVersion = 2, code = wireCode, credentialSha256 = Hash(secret), name, platform = OperatingSystem.IsWindows() ? "windows" : "macos" }, token);
        if (response.StatusCode == HttpStatusCode.Gone && Get("vault") != account) await vault.DeleteAsync(account, token);
        response.EnsureSuccessStatusCode();
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStreamAsync(token));
        var r = doc.RootElement;
        string device = r.GetProperty("deviceId").GetString()!;
        var through = r.GetProperty("receivedThrough").GetInt64();
        if (r.GetProperty("protocolVersion").GetInt32() != 2 || string.IsNullOrWhiteSpace(device) || through < 0) throw new InvalidDataException();
        var expiry = r.GetProperty("expiresAt").GetDateTimeOffset();
        var previous = Get("vault");
        var oldFolders = Get("device") == device ? [] :
            Rows("SELECT k FROM places WHERE enabled=2").Select(row => FolderAccount(row[0])).ToArray();
        using var tx = Transaction();
        if (Get("device") != device)
        {
            Run("INSERT OR IGNORE INTO previous_permission SELECT k FROM places WHERE enabled>0; DELETE FROM reviewed WHERE place IN (SELECT place FROM previous_permission)");
            Set("placesReviewed",""); Set("lastSync",""); Set("timeState","");
            Run("DELETE FROM pending; DELETE FROM delivered; DELETE FROM received; DELETE FROM transmissions; UPDATE places SET enabled=0;");
            ResumeRecovery(); Set("reconcile", "");
            Set("highest", through.ToString());
            Set("attempted", through.ToString());
        }
        else
        {
            var highest = long.Parse(Get("highest"));
            if (through < long.Parse(Get("confirmed")) || through > Math.Max(highest, long.Parse(Rows("SELECT COALESCE(MAX(position),0) FROM transmissions")[0][0]))) throw new InvalidDataException();
            if (Rows("SELECT 1 FROM transmissions LIMIT 1").Count > 0)
            {
                ApplyWatermark(through);
            }
            else Acknowledge(through);
        }
        Set("confirmed", through.ToString()); Set("device", device); Set("vault", account); Set("expiry", expiry.ToString("O")); Set("expired", ""); Set("credentialReason","");
        tx.Commit();
        if (previous.Length != 0 && previous != account) await vault.DeleteAsync(previous, token);
        foreach (var old in oldFolders) await vault.DeleteAsync(old, token);
    }
    void Acknowledge(long through)
    {
        Run("INSERT OR IGNORE INTO received SELECT position,place,s,e FROM pending WHERE position<=$p0", through);
        Run("DELETE FROM pending WHERE position<=$p0", through);
        Run("DELETE FROM transmissions WHERE position<=$p0", through);
    }
    public void ResumeRecovery()
    {
        Set("recoverPaused", ""); Set("recoverAfter", ""); Set("conflicts", "");
    }
    public void RebuildUnsent()
    {
        if (Get("device") == "") return;
        using var tx = Transaction();
        ResumeRecovery(); Set("reconcile", "1");
        var attempted = Math.Max(long.Parse(Get("confirmed")), long.TryParse(Get("attempted"), out var n) ? n : 0);
        Run("DELETE FROM pending WHERE position>$p0", attempted);
        Run("DELETE FROM delivered");
        Run("INSERT INTO delivered SELECT place,s,MAX(e) FROM (SELECT place,s,e FROM received UNION ALL SELECT place,s,e FROM pending) GROUP BY place,s");
        Set("highest", attempted.ToString());
        Set("requeue", "1");
        tx.Commit();
    }
    public async Task<HttpResponseMessage> Post(string path, object body, CancellationToken token)
    {
        var secret = await vault.ReadAsync(Get("vault"), token) ?? throw new InvalidOperationException();
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(Origin, path)) { Content = JsonContent.Create(body) };
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", secret);
        var response = await client.SendAsync(request, token);
        if (response.StatusCode == HttpStatusCode.Unauthorized) {
            string reason="";
            try {
                using var payload=JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(token));
                var root=payload.RootElement;
                if(root.ValueKind==JsonValueKind.Object && root.TryGetProperty("protocolVersion",out var version) &&
                    version.ValueKind==JsonValueKind.Number && version.TryGetInt32(out var number) && number==2 &&
                    ActivityCollector.S(root,"code")=="credentialExpired" && ActivityCollector.S(root,"reason") is ("expired" or "revoked") and var known)
                    reason=known;
            } catch(JsonException) { }
            using var tx=Transaction();
            Set("expired","1"); Set("credentialReason",reason);tx.Commit();
        }
        if (response.StatusCode == HttpStatusCode.TooManyRequests)
        {
            var delay = response.Headers.RetryAfter; var after = delay?.Date ?? DateTimeOffset.UtcNow.Add(delay?.Delta ?? TimeSpan.FromMinutes(1));
            response.Dispose(); throw new RetryLater(after);
        }
        return response;
    }
    static string Instant(long t) => DateTimeOffset.FromUnixTimeSeconds(t).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ssZ", System.Globalization.CultureInfo.InvariantCulture);
    readonly SemaphoreSlim sending = new(1, 1);
    async Task Recover(CancellationToken token)
    {
        var through = await Status(Version, token);
        var latest = Math.Max(long.Parse(Get("highest")), long.Parse(Rows("SELECT COALESCE(MAX(position),0) FROM transmissions")[0][0]));
        if (through < long.Parse(Get("confirmed")) || through > latest) throw new InvalidDataException("受領位置を確認できません。");
        using (var tx = Transaction())
        {
            ApplyWatermark(through);
            tx.Commit();
        }
        var from = DateOnly.TryParseExact(Get("since"), "yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None, out var since)
            ? new DateTimeOffset(since.ToDateTime(TimeOnly.MinValue)).ToUnixTimeSeconds() : 0;
        ActivityCollector.QueuePending(this, from);
    }
    void ApplyWatermark(long through)
    {
        var attempted = long.TryParse(Get("attempted"), out var number) ? number : 0;
        Run("INSERT OR IGNORE INTO transmissions SELECT position,eventId,place,s,e FROM pending WHERE position<=$p0", attempted);
        // A watermark cannot distinguish event IDs that occupied the same position.
        // Unknown legacy IDs and ambiguous intervals remain eligible for collection.
        Run("""
            INSERT OR IGNORE INTO received
            SELECT position,place,s,e FROM transmissions WHERE position<=$p0
            GROUP BY position HAVING COUNT(*)=1 AND MIN(eventId)!=''
            """, through);
        Run("DELETE FROM transmissions WHERE position<=$p0", through);
        Run("DELETE FROM pending; DELETE FROM delivered; INSERT INTO delivered SELECT place,s,MAX(e) FROM received GROUP BY place,s");
        foreach (var key in new[] { "confirmed", "highest", "attempted" }) Set(key, through.ToString());
        Set("requeue", "1");
        Set("reconcile", "");
    }
    public async Task Send(CancellationToken token)
    {
        await sending.WaitAsync(token);
        try { await SendLocked(token); } finally { sending.Release(); }
    }
    async Task SendLocked(CancellationToken token)
    {
        if (Get("recoverPaused") == "1") throw new ReceiptWait(DateTimeOffset.MaxValue);
        if (long.TryParse(Get("recoverAfter"), out var after) && DateTimeOffset.UtcNow.ToUnixTimeSeconds() < after) throw new ReceiptWait(DateTimeOffset.FromUnixTimeSeconds(after));
        if (Get("reconcile") == "1") await Recover(token);
        var deviceId = Get("device");
        var sources = new HashSet<string>(Rows("SELECT k FROM settings WHERE v='on'").Select(row => row[0]));
        var rows = Rows("SELECT position,eventId,s,e,workspace,enabled,source FROM pending JOIN places ON places.k=pending.place ORDER BY position LIMIT 500")
            .TakeWhile(r => r[5] != "0" && r[6].Split('|').All(sources.Contains)).ToList();
        if (rows.Count == 0) return;
        var events = rows.Select(a => new { position = long.Parse(a[0]), eventId = a[1], start = Instant(long.Parse(a[2])), end = Instant(long.Parse(a[3])), workspace = a[4] }).ToList();
        object Body() => new { protocolVersion = 2, deviceId, events };
        while (JsonSerializer.SerializeToUtf8Bytes(Body()).Length > 510 * 1024) events.RemoveRange(events.Count / 2, events.Count - events.Count / 2);
        Set("attempted", Math.Max(long.TryParse(Get("attempted"), out var n) ? n : 0, events[^1].position).ToString());
        using var response = await Post("v1/device-events", Body(), token);
        if (response.StatusCode == HttpStatusCode.Conflict)
        {
            using var conflict = JsonDocument.Parse(await response.Content.ReadAsStreamAsync(token));
            if (ActivityCollector.S(conflict.RootElement, "code") == "eventConflict")
            {
                Set("reconcile", "1");
                var tries = Math.Min(6, (int.TryParse(Get("conflicts"), out var count) ? count : 0) + 1);
                Set("conflicts", tries.ToString());
                var delay = DateTimeOffset.UtcNow.AddSeconds(Math.Min(900, 15 * (1 << tries)));
                Set("recoverAfter", delay.ToUnixTimeSeconds().ToString());
                if (tries == 6) Set("recoverPaused", "1");
                await Recover(token); throw new ReceiptWait(tries == 6 ? DateTimeOffset.MaxValue : delay);
            }
        }
        response.EnsureSuccessStatusCode();
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStreamAsync(token));
        var r = doc.RootElement; var ack = r.GetProperty("receivedThrough").GetInt64();
        if (r.GetProperty("protocolVersion").GetInt32() != 2 || r.GetProperty("deviceId").GetString() != deviceId ||
            ack < events[0].position - 1 || ack > events[^1].position) throw new InvalidDataException();
        using var tx = Transaction(); Set("recoverAfter", ""); Set("conflicts", ""); Acknowledge(ack); Set("confirmed", ack.ToString()); tx.Commit();
        SuccessfulRequests++;
    }
    public async Task<long> Status(string version, CancellationToken token)
    {
        using var response = await Post("v1/device-status", new { protocolVersion = 2, deviceId = Get("device"), appVersion = version, pending = long.Parse(Rows("SELECT COUNT(*) FROM pending")[0][0]) }, token);
        response.EnsureSuccessStatusCode();
        if (response.StatusCode != HttpStatusCode.OK) throw new InvalidDataException();
        using var json = JsonDocument.Parse(await response.Content.ReadAsStreamAsync(token));
        var root = json.RootElement;
        if (root.ValueKind != JsonValueKind.Object || root.EnumerateObject().Count() != 2 || !root.TryGetProperty("protocolVersion", out var versionField) || !versionField.TryGetInt32(out var versionNumber) || versionNumber != 2 || !root.TryGetProperty("receivedThrough", out var receipt) || !receipt.TryGetInt64(out var position) || position < 0) throw new InvalidDataException();
        SuccessfulRequests++;
        return position;
    }
}
