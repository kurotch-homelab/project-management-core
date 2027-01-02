using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ProjectManagement.Agent.Platform;
using ProjectManagement.Agent.Sync;

namespace DesktopChecks;

internal static partial class Program
{
    static async Task StopWriterTree(string executable, string[] prefix)
    {
        var channel = "agent-test-" + Guid.NewGuid().ToString("N");
        using var pipe = new System.IO.Pipes.NamedPipeServerStream(channel, System.IO.Pipes.PipeDirection.In, 1,
            System.IO.Pipes.PipeTransmissionMode.Byte, System.IO.Pipes.PipeOptions.Asynchronous | System.IO.Pipes.PipeOptions.CurrentUserOnly);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var writer = new StdinReportWriter("fixture", executable, [.. prefix, "--writer-tree", channel]);
        var work = writer.Write("example", 100, stop.Token);
        await pipe.WaitForConnectionAsync(stop.Token); var id = new byte[4]; await pipe.ReadExactlyAsync(id, stop.Token);
        using var descendant = System.Diagnostics.Process.GetProcessById(BitConverter.ToInt32(id));
        await stop.CancelAsync();
        try { await work; } catch (OperationCanceledException) { }
        Check(descendant.WaitForExit(3000), "Cancel terminates descendants of the report CLI");
    }
    sealed class GenerationHub : HttpMessageHandler
    {
        public int Calls;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            using var json = JsonDocument.Parse(await request.Content!.ReadAsStreamAsync(token)); var r = json.RootElement;
            Check(r.GetProperty("deviceId").GetString() == "example", "Device-scoped generation");
            Calls++;
            if (path.EndsWith("/claim"))
            {
                Check(r.GetProperty("providers").EnumerateArray().Single().GetString() == "fixture", "Only verified fixture offered");
                return new(HttpStatusCode.OK)
                {
                    Content = JsonContent.Create(new
                    {
                        protocolVersion = 2,
                        jobId = "sample",
                        lease = "example-lease",
                        provider = "fixture",
                        prompt = "架空の作業".PadRight(299999, '文') + "終",
                        maxOutputChars = 100
                    })
                };
            }
            Check(path == "/v1/device-generation/sample/result" && r.GetProperty("text").GetString() == "検証用の下書き"
                && r.GetProperty("lease").GetString() == "example-lease", "Return only the synthetic draft on its lease");
            return new(HttpStatusCode.NoContent);
        }
    }
    static async Task GenerationChecks(IReportWriter writer)
    {
        var temp = Directory.CreateTempSubdirectory("agent-generation-");
        try
        {
            using var hub = new GenerationHub(); using var http = new HttpClient(hub); var vault = new FakePlatform();
            await vault.SaveAsync("fixture", "credential", default);
            using var p = new DeviceProfile(temp.FullName, new Uri("https://example.test"), http, vault);
            p.Set("device", "example"); p.Set("vault", "fixture");
            var runner = new ReportGeneration(p, [writer]);
            await runner.Poll(default); Check(hub.Calls == 0, "Generation is opt-in");
            p.Set("generation", "on"); await new ReportGeneration(p, []).Poll(default); Check(hub.Calls == 0, "No unsupported claims");
            await runner.Poll(default); Check(hub.Calls == 2, "Claim and deliver");
        }
        finally { temp.Delete(true); }
    }
    sealed class MaterialHub : HttpMessageHandler
    {
        public int Calls;
        public List<string> Items = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken token)
        {
            Check(req.RequestUri!.AbsolutePath == "/v1/device-materials", "Separate consent endpoint");
            var json = await req.Content!.ReadAsStringAsync(token);
            using var doc = JsonDocument.Parse(json);
            var items = doc.RootElement.GetProperty("items");
            Check(!json.Contains("synthetic-password") && !json.Contains("fake-command") && !json.Contains("hidden-marker"), "Redact credentials and ignore automatic messages");
            Items.AddRange(items.EnumerateArray().Select(e => e.GetProperty("materialId").GetString()!));
            if (++Calls == 1) throw new HttpRequestException("Synthetic lost response");
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { protocolVersion = 2, deviceId = "example", accepted = Items.Distinct() }) };
        }
    }
    static async Task MaterialChecks()
    {
        var temp = Directory.CreateTempSubdirectory("agent-material-");
        try
        {
            var folder = Directory.CreateDirectory(Path.Combine(temp.FullName, "inputs")).FullName;
            var body = "The report marker is present. password=synthetic-password";
            string User(string id, object content, bool meta = false) => JsonSerializer.Serialize(new
            {
                type = "user",
                uuid = id,
                sessionId = "sample-session",
                isMeta = meta,
                cwd = temp.FullName,
                timestamp = "2026-01-01T00:00:01Z",
                message = new { role = "user", content }
            });
            File.WriteAllLines(Path.Combine(folder, "sample.jsonl"), [User("a",body),User("a",body),User("b","<command-name>fake-command</command-name>"),
                User("c","hidden-marker",true),User("d",new[]{new{type="tool_result",content="hidden-marker"}})]);
            using var hub = new MaterialHub(); using var http = new HttpClient(hub); var vault = new FakePlatform();
            await vault.SaveAsync("fixture", "credential", default);
            using var p = new DeviceProfile(temp.FullName, new Uri("https://example.test"), http, vault); p.Set("device", "example"); p.Set("vault", "fixture");
            var c = new ActivityCollector(p, FileIdentity.FromHandle, _ => "example"); var materials = new ReportMaterials(p, c, FileIdentity.FromHandle);
            c.Collect("claude", folder, 0, 1900000000, default);
            await materials.Scan("claude", folder, 0, 1900000000, default); Check(hub.Calls == 0, "Default deny");
            p.Run("UPDATE places SET enabled=1"); await materials.Scan("claude", folder, 0, 1900000000, default);
            Check(hub.Calls == 0, "Time-only omits text");
            p.Run("UPDATE places SET enabled=2");
            try { await materials.Scan("claude", folder, 0, 1900000000, default); } catch (HttpRequestException) { }
            Check(p.Rows("SELECT * FROM material_cursors").Count == 0, "Lost receipt retains read position");
            await materials.Scan("claude", folder, 0, 1900000000, default); await materials.Scan("claude", folder, 0, 1900000000, default);
            Check(hub.Calls == 2 && hub.Items.Count == 2 && hub.Items.Distinct().Count() == 1, "Replay sends identical identity once per batch");
            foreach (var file in Directory.GetFiles(temp.FullName))
            {
                using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                using var reader = new StreamReader(stream);
                var bytes = reader.ReadToEnd();
                Check(!bytes.Contains("The report marker") && !bytes.Contains("synthetic-password"), "No body in database or journal");
            }
            foreach (var secret in new[]{"Bearer example-value","Basic ZGVtbw==","-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----",
                "https://name:secret@example.test","ghp_syntheticexample","/example/private/data","C:\\Example\\private.txt"})
            {
                Check(!ReportMaterials.Clean(secret, "example").Contains(secret), "Remove protected material");
            }
        }
        finally { temp.Delete(true); }
    }
}
