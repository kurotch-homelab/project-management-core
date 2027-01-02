using ProjectManagement.Agent.Platform;
using ProjectManagement.Agent.Sync;
using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;

namespace DesktopChecks;

internal static partial class Program
{
    sealed class PairHub : HttpMessageHandler
    {
        public bool Drop = true, DropRegistration = true;
        public string Digest = "", Last = "";
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            using var data = JsonDocument.Parse(await request.Content!.ReadAsStreamAsync(token));
            var root = data.RootElement;
            if (request.RequestUri!.AbsolutePath.EndsWith("registrations"))
            {
                Check(request.Headers.Authorization == null && root.EnumerateObject().Count() == 5, "Registration contains only the digest and metadata");
                var hash = root.GetProperty("credentialSha256").GetString()!;
                if (Digest != "") Check(hash == Digest, "Registration retry preserves digest");
                Digest = hash;
                if (DropRegistration) { DropRegistration = false; throw new HttpRequestException(); }
                return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { protocolVersion = 2, deviceId = "fixture-device", number = 1, receivedThrough = 0, expiresAt = "2032-01-01T00:00:00Z" }) };
            }
            Check(DeviceProfile.Hash(request.Headers.Authorization!.Parameter!) == Digest, "Authenticated request");
            var body = root.GetRawText();
            Check(!body.Contains("example-private-text") && !body.Contains("jsonl"), "Only intervals leave the collector");
            if (Drop) { Drop = false; Last = body; throw new HttpRequestException(); }
            Check(body == Last, "Durable positions and event identity");
            var events = root.GetProperty("events");
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { protocolVersion = 2, deviceId = "fixture-device", receivedThrough = events[events.GetArrayLength() - 1].GetProperty("position").GetInt64() }) };
        }
    }
    static async Task ActivityChecks()
    {
        var temp = Directory.CreateTempSubdirectory("agent-input-");
        try
        {
            using var handler = new PairHub(); using var http = new HttpClient(handler); var vault = new FakePlatform();
            DeviceProfile Open() => new(temp.FullName, new Uri("https://example.test"), http, vault);
            var root = Directory.CreateDirectory(Path.Combine(temp.FullName, "source")).FullName;
            var file = Path.Combine(root, "example.jsonl");
            string Line(int second, string uuid) => JsonSerializer.Serialize(new
            {
                timestamp = DateTimeOffset.UnixEpoch.AddSeconds(second),
                uuid,
                cwd = temp.FullName,
                type = "assistant",
                message = new { role = "assistant", content = "example-private-text" }
            });
            File.WriteAllText(file, Line(200, "one") + "\n" + Line(225, "two") + "\n" + Line(225, "two") + "\n" + "{}\n" + Line(400, "three"));
            using (var p = Open())
            {
                try { await p.Register("1234-5678-9ABC-DEFG-HJKM", "example", default); } catch (HttpRequestException) { }
                await p.Register("1234-5678-9ABC-DEFG-HJKM", "example", default);
                p.Set("claude", "on");
                var c = new ActivityCollector(p, FileIdentity.FromHandle, _ => "example");
                c.Collect("claude", root, 190, 500, default); c.Queue(190);
                Check(p.Rows("SELECT * FROM pending").Count == 0, "Workspace defaults to off");
                Check(p.Rows("SELECT t FROM seen").Count == 2, "Skip duplicate and partial lines");
                File.AppendAllText(file, "\n"); c.Collect("claude", root, 190, 500, default);
                p.Run("UPDATE places SET enabled=1"); c.Queue(190);
                var spans = p.Rows("SELECT s,e FROM pending ORDER BY position");
                Check(spans.Count == 2 && spans[0].SequenceEqual(new[] { "200", "226" }) && spans[1].SequenceEqual(new[] { "400", "401" }), "Backfill complete intervals");
                try { await p.Send(default); } catch (HttpRequestException) { }
            }
            using (var p = Open()) { await p.Send(default); Check(p.Get("confirmed") == "2", "Receipt after restart"); }
            using (var p = new DeviceProfile(temp.FullName, new Uri("https://second.example.test"), http, vault))
            {
                Check(p.Get("device") == "" && p.Rows("SELECT * FROM places").Count == 0, "Origins isolate approvals and queue");
            }
        }
        finally { temp.Delete(true); }
    }
    static void ReadOnlyTrial()
    {
        var timer = Stopwatch.StartNew(); var tmp = Directory.CreateTempSubdirectory("agent-read-");
        try
        {
            using var http = new HttpClient(new PairHub()); using var p = new DeviceProfile(tmp.FullName, new Uri("https://example.test"), http, new FakePlatform());
            var collector = new ActivityCollector(p, FileIdentity.FromHandle, cwd => "sample-" + DeviceProfile.Hash(cwd));
            var now = DateTimeOffset.Now; long from = new DateTimeOffset(new DateTime(now.Year, now.Month, 1)).ToUnixTimeSeconds();
            foreach (var source in new[] { "claude", "codex" }) collector.Collect(source, ActivityCollector.Root(source), from, now.ToUnixTimeSeconds(), default);
            Console.WriteLine($"files={p.Rows("SELECT COUNT(*) FROM cursors")[0][0]} observations={p.Rows("SELECT COUNT(*) FROM seen")[0][0]} intervals={p.Rows("SELECT COUNT(*) FROM spans")[0][0]} elapsedMs={timer.ElapsedMilliseconds} peakBytes={Process.GetCurrentProcess().PeakWorkingSet64}");
        }
        finally { tmp.Delete(true); }
    }
}
