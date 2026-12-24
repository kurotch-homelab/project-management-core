using System.Net;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using DesktopProgram = ProjectManagement.Agent.Desktop.Program;

namespace DesktopChecks;

// A loopback-only peer for one synthetic device. Keep received events in memory.
internal sealed class LocalHub : IAsyncDisposable
{
    private readonly WebApplication app;
    internal Uri Address => new(app.Urls.Single());
    internal readonly Dictionary<long, JsonElement> Events = [];
    internal readonly List<string> Bodies = [];
    private long receivedThrough, duplicates;
    internal bool DropAfterTwo;
    internal bool Offline;
    internal TaskCompletionSource? Hold;

    internal LocalHub(int port)
    {
        var builder = WebApplication.CreateSlimBuilder(new WebApplicationOptions { EnvironmentName = "Production" });
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(options => options.Limits.MaxRequestBodySize = 1024 * 1024);
        builder.WebHost.UseUrls($"http://127.0.0.1:{port}");
        app = builder.Build();
        app.MapGet("/", (HttpContext context) =>
        {
            context.Response.Headers.CacheControl = "no-store";
            lock (Events) return Results.Json(new { uniqueEvents = Events.Count, receivedThrough, duplicates });
        });
        app.MapPost("/v1/device-events", ReceiveAsync);
    }

    internal Task StartAsync() => app.StartAsync();
    internal Task RunAsync() => app.RunAsync();

    private async Task ReceiveAsync(HttpContext context)
    {
        if (context.Request.Headers.Authorization != "Bearer " + DesktopProgram.DemoCredential)
        {
            context.Response.StatusCode = (int)HttpStatusCode.Unauthorized;
            await context.Response.WriteAsJsonAsync(new { protocolVersion = 1, code = "credentialExpired" });
            return;
        }
        using var reader = new StreamReader(context.Request.Body);
        string text = await reader.ReadToEndAsync(context.RequestAborted);
        using var json = JsonDocument.Parse(text);
        var batch = json.RootElement;
        if (batch.GetProperty("protocolVersion").GetInt32() != 1 ||
            batch.GetProperty("deviceId").GetString() != DesktopProgram.DemoDevice)
        {
            context.Response.StatusCode = 400;
            return;
        }
        long through;
        lock (Events)
        {
            Bodies.Add(text);
            if (Offline) { context.Response.StatusCode = 503; return; }
            foreach (var item in batch.GetProperty("events").EnumerateArray())
            {
                var pos = item.GetProperty("position").GetInt64();
                if (Events.TryGetValue(pos, out var saved))
                {
                    if (!JsonElement.DeepEquals(saved, item))
                    {
                        context.Response.StatusCode = 409;
                        return;
                    }
                    duplicates++;
                }
                else
                {
                    Events.Add(pos, item.Clone());
                    while (Events.ContainsKey(receivedThrough + 1)) receivedThrough++;
                }
                if (DropAfterTwo && Events.Count == 2)
                {
                    DropAfterTwo = false;
                    context.Abort();
                    return;
                }
            }
            through = receivedThrough;
        }
        if (Hold != null)
        {
            Hold.TrySetResult();
            await Task.Delay(Timeout.Infinite, context.RequestAborted);
        }
        await context.Response.WriteAsJsonAsync(new { protocolVersion = 1, deviceId = DesktopProgram.DemoDevice,
            receivedThrough = through });
    }

    public async ValueTask DisposeAsync()
    {
        await app.StopAsync();
        await app.DisposeAsync();
    }
}
