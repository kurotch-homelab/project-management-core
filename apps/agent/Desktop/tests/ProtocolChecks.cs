using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using ProjectManagement.Agent.Sync;
namespace DesktopChecks;

internal static partial class Program
{
    static JsonNode Example(string name) => JsonNode.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "protocol", name + ".json")))!;
    sealed class ExampleHub : HttpMessageHandler
    {
        public readonly Queue<(JsonNode Request, JsonNode Response)> Steps = new();
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var next = Steps.Dequeue();
            var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(token));
            Check(JsonNode.DeepEquals(body, next.Request), "Request matches the shared v2 example at " + request.RequestUri!.AbsolutePath);
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(next.Response) };
        }
    }
    sealed class ExampleWriter(string provider, string prompt, string result) : IReportWriter
    {
        public string Provider => provider;
        public Task<string> Write(string text, int max, CancellationToken token)
        {
            Check(text == prompt && result.Length <= max, "Claim fields reach the writer"); return Task.FromResult(result);
        }
    }
    static async Task ProtocolExamples()
    {
        var temp = Directory.CreateTempSubdirectory("agent-protocol-");
        try
        {
            using var hub = new ExampleHub(); using var client = new HttpClient(hub); var vault = new FakePlatform();
            using var profile = new DeviceProfile(temp.FullName, new Uri("https://example.test"), client, vault);
            var registration = Example("registration-lost-response"); var step = registration["steps"]![1]!;
            var request = step["request"]!.DeepClone(); request["platform"] = OperatingSystem.IsWindows() ? "windows" : "macos";
            var code = (string)request["code"]!;
            await vault.SaveAsync("pair-" + DeviceProfile.Hash(profile.Origin.AbsoluteUri + code.Replace("-", "")), (string)registration["credential"]!, default);
            hub.Steps.Enqueue((request, step["response"]!)); await profile.Register(code, (string)request["name"]!, default);
            var retry = Example("retry"); var events = retry["request"]!["events"]!.AsArray(); profile.Set("claude", "on");
            foreach (var row in events)
            {
                var workspace = (string)row!["workspace"]!;
                profile.Run("INSERT OR IGNORE INTO places VALUES($p0,$p0,1)", workspace);
                profile.Run("INSERT INTO pending VALUES($p0,$p1,$p2,$p3,$p4,$p4,'claude')", (long)row["position"]!, (string)row["eventId"]!,
                    DateTimeOffset.Parse((string)row["start"]!).ToUnixTimeSeconds(), DateTimeOffset.Parse((string)row["end"]!).ToUnixTimeSeconds(), workspace);
            }
            hub.Steps.Enqueue((retry["request"]!, retry["response"]!)); await profile.Send(default);
            var status = Example("status");
            var statusRequest = status["request"]!.DeepClone(); statusRequest["deviceId"] = profile.Get("device"); statusRequest["pending"] = 0;
            hub.Steps.Enqueue((statusRequest, status["response"]!));
            Check(await profile.Status((string)statusRequest["appVersion"]!, default) == 3, "Shared receipt watermark");
            foreach (var invalid in status["invalidResponses"]!.AsArray())
            {
                hub.Steps.Enqueue((statusRequest, invalid!));
                try { await profile.Status((string)statusRequest["appVersion"]!, default); throw new Exception("Invalid status accepted"); }
                catch (InvalidDataException) { }
            }
            var material = Example("report-materials")["request"]!["items"]![0]!;
            var data = material.Deserialize<ReportMaterial>(JsonSerializerOptions.Web)!;
            Check(JsonNode.DeepEquals(JsonSerializer.SerializeToNode(data, JsonSerializerOptions.Web), material), "Report material example roundtrip");
            var job = Example("report-generation"); var claim = job["claim"]!; var res = job["result"]!["request"]!;
            profile.Set("generation", "on");
            hub.Steps.Enqueue((claim["request"]!, claim["response"]!)); hub.Steps.Enqueue((res, new JsonObject()));
            var writers = claim["request"]!["providers"]!.AsArray().Select(x => (IReportWriter)new ExampleWriter((string)x!,
                (string)claim["response"]!["prompt"]!, (string)res["text"]!)).ToArray();
            await new ReportGeneration(profile, writers).Poll(default);
            Check(hub.Steps.Count == 0, "All fixture exchanges consumed");
        }
        finally { temp.Delete(true); }
    }
}
