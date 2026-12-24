using System.Net;
using System.Text;
using System.Text.Json;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Sync;

static class Check
{
    internal static void That(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    internal static JsonElement Example(string name) => JsonSerializer.Deserialize<JsonElement>(
        File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "examples", name + ".json")));

    internal static async Task ThrowsAsync<T>(Func<Task> action) where T : Exception
    {
        try { await action(); }
        catch (T) { return; }
        throw new InvalidOperationException($"Expected {typeof(T).Name}.");
    }
}

sealed class FileInput : IInputReader
{
    public const string Approved = "mock/approved.activity";
    public string Identity = "fake-file-a";
    public bool Accessible = true;
    public bool ReplaceOnRead;
    public int Probes;
    public readonly Dictionary<string, List<InputRecord>> Files = [];

    public ValueTask<string?> IdentifyAsync(string path, CancellationToken token)
    {
        Check.That(path == Approved, "Only approved input may be probed.");
        Probes++;
        return ValueTask.FromResult<string?>(Identity);
    }

    public ValueTask<IReadOnlyList<InputRecord>> ReadAsync(string path, string identity, long offset, CancellationToken token)
    {
        if (!Accessible) throw new UnauthorizedAccessException("Synthetic permission revoked.");
        if (ReplaceOnRead) { Identity = "fake-file-b"; ReplaceOnRead = false; }
        IReadOnlyList<InputRecord> result = identity == Identity ? Files[identity].Skip(checked((int)offset)).ToArray() : [];
        return ValueTask.FromResult(result);
    }
}

sealed class Platform : IDeviceCredentialStore, IWebLauncher
{
    public const string TestCredential = "synthetic-test-credential";
    public string? Current = TestCredential;
    public ValueTask<string?> ReadAsync(string id, CancellationToken token) => ValueTask.FromResult(Current);
    public ValueTask SaveAsync(string id, string credential, CancellationToken token)
    {
        Current = credential;
        return ValueTask.CompletedTask;
    }
    public ValueTask DeleteAsync(string id, CancellationToken token)
    {
        Current = null;
        return ValueTask.CompletedTask;
    }
    public ValueTask OpenAsync(CancellationToken token) => ValueTask.CompletedTask;
}

sealed class Hub : HttpMessageHandler
{
    public readonly List<JsonElement> Requests = [];
    public Func<JsonElement, Task<HttpResponseMessage>> Respond = _ => throw new HttpRequestException("Offline.");

    public static HttpResponseMessage Reply(HttpStatusCode status, string body) =>
        new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    public void Next(HttpStatusCode status, JsonElement body) =>
        Respond = _ => Task.FromResult(Reply(status, body.GetRawText()));

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage message, CancellationToken token)
    {
        Check.That(message.Method == HttpMethod.Post && message.RequestUri?.AbsolutePath == "/v1/device-events",
            "Use the v1 POST endpoint.");
        Check.That(message.Headers.Authorization?.Scheme == "Bearer" &&
            message.Headers.Authorization.Parameter == Platform.TestCredential, "Use the credential only for authorization.");
        var body = await message.Content!.ReadAsStringAsync(token);
        var request = JsonSerializer.Deserialize<JsonElement>(body);
        Check.That(!body.Contains(Platform.TestCredential) && !body.Contains(FileInput.Approved) &&
            !body.Contains("fake-file") && request.GetPropertyCount() == 3, "Only the v1 batch may leave the device.");
        Check.That(request.GetProperty("events").EnumerateArray().All(e => e.GetPropertyCount() == 3),
            "Only event identity, position and UTC seconds may leave the device.");
        Requests.Add(request);
        return await Respond(request);
    }
}

sealed class Fixture : IDisposable
{
    public readonly DirectoryInfo Directory = System.IO.Directory.CreateTempSubdirectory("device-sync-");
    public readonly Platform Platform = new();
    public readonly FileInput Input = new();
    public readonly Hub Hub = new();
    private readonly HttpClient client;
    private int ids;
    public readonly JsonElement Retry = Check.Example("retry");

    public Fixture()
    {
        client = new(Hub) { BaseAddress = new Uri("https://hub.invalid/") };
        Input.Files[Input.Identity] = Retry.GetProperty("request").GetProperty("events").EnumerateArray()
            .Select(e => new InputRecord(InputKind.WorkActivity, e.GetProperty("capturedAt").GetDateTimeOffset())).ToList();
    }

    public string Device => Retry.GetProperty("request").GetProperty("deviceId").GetString()!;
    public FileInfo StateFile => Directory.GetFiles("queue.json", SearchOption.AllDirectories).Single();

    public Task<DeviceSync> OpenAsync(string? device = null, Func<CancellationToken, ValueTask>? register = null,
        IInputReader? reader = null, string[]? paths = null) => DeviceSync.OpenAsync(Directory.FullName, device ?? Device,
        paths ?? [FileInput.Approved], reader ?? Input, Platform, client, Platform,
        register ?? (token => Platform.SaveAsync(device ?? Device, Platform.TestCredential, token)), () => $"sample-{++ids}");

    public async Task<DeviceSync> WithPendingAsync()
    {
        var agent = await OpenAsync();
        await agent.ExecuteAsync(AgentCommand.Start, default);
        await agent.CollectAsync(FileInput.Approved);
        return agent;
    }

    public void Dispose()
    {
        client.Dispose();
        Directory.Delete(recursive: true);
    }
}
