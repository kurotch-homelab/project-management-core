using System.Net;
using System.Text.Json;

namespace ProjectManagement.Agent.Sync;

public interface IReportWriter
{
    string Provider { get; }
    Task<string> Write(string prompt, int maxOutput, CancellationToken token);
}
public sealed class ReportError(string code) : IOException("Report provider could not complete the job")
{
    public string Code { get; } = code;
}

// The device advertises providers in the owner's preference order.
public sealed class ReportGeneration(DeviceProfile profile, IReadOnlyList<IReportWriter> writers)
{
    public string? LastError { get; private set; }
    public async Task Poll(CancellationToken stop)
    {
        if (profile.Get("generation") != "on" || writers.Count == 0) return;
        var deviceId = profile.Get("device");
        using var claim = await profile.Post("v1/device-generation/claim", new { protocolVersion = 2, deviceId, providers = writers.Select(w => w.Provider) }, stop);
        if (claim.StatusCode == HttpStatusCode.NoContent) return;
        claim.EnsureSuccessStatusCode();
        using var json = JsonDocument.Parse(await claim.Content.ReadAsStreamAsync(stop)); var job = json.RootElement;
        var writer = writers.SingleOrDefault(w => w.Provider == job.GetProperty("provider").GetString());
        var id = job.GetProperty("jobId").GetString()!; var lease = job.GetProperty("lease").GetString()!;
        var prompt = job.GetProperty("prompt").GetString()!; var max = job.GetProperty("maxOutputChars").GetInt32();
        if (job.GetProperty("protocolVersion").GetInt32() != 2 || writer == null || id.Length == 0 || id is "." or ".." ||
            !id.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_') || string.IsNullOrEmpty(lease) || prompt.Length > 400000 || max < 1) throw new InvalidDataException();
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop); limit.CancelAfter(TimeSpan.FromMinutes(15));
        var prefix = "v1/device-generation/" + id + "/"; bool lost = false;
        async Task Heartbeats()
        {
            try
            {
                using var timer = new PeriodicTimer(TimeSpan.FromMinutes(1));
                while (await timer.WaitForNextTickAsync(limit.Token))
                {
                    using var r = await profile.Post(prefix + "heartbeat", new { protocolVersion = 2, deviceId, lease }, limit.Token);
                    r.EnsureSuccessStatusCode();
                }
            }
            catch (OperationCanceledException) when (limit.IsCancellationRequested) { }
            catch (HttpRequestException) { lost = true; await limit.CancelAsync(); }
        }
        var pulse = Heartbeats(); object result;
        try
        {
            var text = await writer.Write(prompt, max, limit.Token);
            if (string.IsNullOrWhiteSpace(text) || text.Length > max) throw new InvalidDataException();
            result = new { protocolVersion = 2, deviceId, lease, text };
        }
        catch (OperationCanceledException) when (!stop.IsCancellationRequested) { result = new { protocolVersion = 2, deviceId, lease, error = "timeout" }; }
        catch (ReportError e) { LastError = e.Code; result = new { protocolVersion = 2, deviceId, lease, error = e.Code }; }
        catch (Exception e) when (e is not OperationCanceledException) { result = new { protocolVersion = 2, deviceId, lease, error = "failed" }; }
        finally { await limit.CancelAsync(); await pulse; }
        if (lost) return;
        for (int attempt = 0; ; attempt++)
        {
            try
            {
                using var r = await profile.Post(prefix + "result", result, stop);
                if (r.StatusCode == HttpStatusCode.Conflict) return;
                r.EnsureSuccessStatusCode(); return;
            }
            catch (HttpRequestException) when (attempt < 2) { await Task.Delay(TimeSpan.FromSeconds(2 << attempt), stop); }
        }
    }
}
