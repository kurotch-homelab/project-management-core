using Microsoft.Data.Sqlite;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Sync;

// One profile per HTTPS origin. Queue positions and approvals belong to the device on that origin.
public sealed class DeviceProfile : IDisposable
{
    readonly SqliteConnection db;
    readonly HttpClient client;
    readonly IDeviceCredentialStore vault;
    public Uri Origin { get; }
    public static string Hash(string value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    public static Uri ParseOrigin(string value)
    {
        var uri = new Uri(value.Trim(), UriKind.Absolute);
        if (uri.Scheme != "https" || uri.UserInfo.Length != 0 || uri.AbsolutePath != "/" ||
            uri.Query.Length != 0 || uri.Fragment.Length != 0) throw new FormatException("HTTPS のオリジンを指定してください。");
        return uri;
    }
    public DeviceProfile(string directory, Uri origin, HttpClient client, IDeviceCredentialStore vault)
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
            CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY,source TEXT,place TEXT,t INTEGER);
            CREATE INDEX IF NOT EXISTS timeline ON seen(source,place,t);
            CREATE INDEX IF NOT EXISTS observations_per_place ON seen(place);
            CREATE TABLE IF NOT EXISTS spans(source TEXT,place TEXT,s INTEGER,e INTEGER,PRIMARY KEY(source,place,s));
            CREATE TABLE IF NOT EXISTS pending(position INTEGER PRIMARY KEY,eventId TEXT,s INTEGER,e INTEGER,workspace TEXT,place TEXT,source TEXT);
            CREATE TABLE IF NOT EXISTS delivered(place TEXT,s INTEGER,e INTEGER,PRIMARY KEY(place,s));
            CREATE TABLE IF NOT EXISTS received(position INTEGER PRIMARY KEY,place TEXT,s INTEGER,e INTEGER);
            CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY,place TEXT,t INTEGER);
            CREATE TABLE IF NOT EXISTS tool_results(id TEXT PRIMARY KEY,t INTEGER);
            CREATE TABLE IF NOT EXISTS cursors(id TEXT PRIMARY KEY,n INTEGER,cwd TEXT,stamp TEXT);
            CREATE TABLE IF NOT EXISTS material_cursors(id TEXT PRIMARY KEY,n INTEGER,place TEXT,session TEXT,stamp TEXT);
            CREATE TABLE IF NOT EXISTS material_receipts(id TEXT PRIMARY KEY);
            """);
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
        name = name.Trim(); if (name.Length is < 1 or > 60) throw new ArgumentException("端末名は1〜60文字です。");
        code = string.Concat(code.Where(c => c != '-' && !char.IsWhiteSpace(c))).ToUpperInvariant().Replace('O', '0').Replace('I', '1').Replace('L', '1');
        if (code.Length != 20 || code.Any(c => !"0123456789ABCDEFGHJKMNPQRSTVWXYZ".Contains(c))) throw new ArgumentException("登録コードを確認してください。");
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
            Run("DELETE FROM pending; DELETE FROM delivered; DELETE FROM received; UPDATE places SET enabled=0;");
            Set("highest", through.ToString());
            Set("attempted", through.ToString());
        }
        else if (through < long.Parse(Get("confirmed")) || through > long.Parse(Get("highest"))) throw new InvalidDataException();
        Acknowledge(through);
        Set("confirmed", through.ToString()); Set("device", device); Set("vault", account); Set("expiry", expiry.ToString("O")); Set("expired", "");
        tx.Commit();
        if (previous.Length != 0 && previous != account) await vault.DeleteAsync(previous, token);
        foreach (var old in oldFolders) await vault.DeleteAsync(old, token);
    }
    void Acknowledge(long through)
    {
        Run("INSERT OR IGNORE INTO received SELECT position,place,s,e FROM pending WHERE position<=$p0", through);
        Run("DELETE FROM pending WHERE position<=$p0", through);
    }
    public void RebuildUnsent()
    {
        if (Get("device") == "") return;
        using var tx = Transaction();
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
        if (response.StatusCode == HttpStatusCode.Unauthorized) Set("expired", "1");
        return response;
    }
    static string Instant(long t) => DateTimeOffset.FromUnixTimeSeconds(t).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ssZ", System.Globalization.CultureInfo.InvariantCulture);
    public async Task Send(CancellationToken token)
    {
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
        response.EnsureSuccessStatusCode();
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStreamAsync(token));
        var r = doc.RootElement; var ack = r.GetProperty("receivedThrough").GetInt64();
        if (r.GetProperty("protocolVersion").GetInt32() != 2 || r.GetProperty("deviceId").GetString() != deviceId ||
            ack < events[0].position - 1 || ack > events[^1].position) throw new InvalidDataException();
        using var tx = Transaction(); Acknowledge(ack); Set("confirmed", ack.ToString()); tx.Commit();
    }
    public async Task Status(string version, CancellationToken token)
    {
        using var response = await Post("v1/device-status", new { protocolVersion = 2, deviceId = Get("device"), appVersion = version, pending = long.Parse(Rows("SELECT COUNT(*) FROM pending")[0][0]) }, token);
        response.EnsureSuccessStatusCode();
    }
}
