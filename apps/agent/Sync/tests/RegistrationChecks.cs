using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Sync;

static class RegistrationChecks
{
    internal static async Task RunAsync()
    {
        await RecoverAsync(keepPending: false);
        await RecoverAsync(keepPending: true);

        using var f = new Fixture();
        await using (var agent = await f.WithPendingAsync())
        {
            await agent.SendAsync(); // Offline, waiting with three pending.
        }
        await using (var waiting = await f.OpenAsync())
            Check.That(waiting.Snapshot.Phase == SyncPhase.WaitingToRetry, "With credentials, preserve retry state.");
        f.Platform.Current = null;
        await using (var missing = await f.OpenAsync()) CheckRegistrationMenu(missing.Snapshot);
        using var stopped = new Fixture();
        await using (var agent = await stopped.WithPendingAsync())
            await agent.ExecuteAsync(AgentCommand.Stop, default);
        await using (var agent = await stopped.OpenAsync())
            Check.That(agent.Snapshot.Phase == SyncPhase.Stopped, "Restore explicit stop with credentials.");
        stopped.Platform.Current = null;
        await using (var agent = await stopped.OpenAsync())
        {
            CheckRegistrationMenu(agent.Snapshot);
            await agent.ExecuteAsync(AgentCommand.RegisterDevice, default);
        }
        await using var stillStopped = await stopped.OpenAsync();
        Check.That(stillStopped.Snapshot.Phase == SyncPhase.Stopped && stopped.Hub.Requests.Count == 0,
            "Re-registering a stopped device leaves it stopped.");

        using var outdated = new Fixture();
        await using (var agent = await outdated.WithPendingAsync())
        {
            outdated.Hub.Next(HttpStatusCode.UnprocessableEntity, Check.Example("old-version").GetProperty("response"));
            await agent.SendAsync();
        }
        outdated.Platform.Current = null;
        await using var update = await outdated.OpenAsync();
        Check.That(update.Snapshot.Phase == SyncPhase.UpdateRequired &&
            !AgentMenu.Actions(update.Snapshot).Single(a => a.Command == AgentCommand.RegisterDevice).Enabled,
            "Missing credentials cannot bypass an unsupported version.");
        await Check.ThrowsAsync<InvalidOperationException>(() => update.ExecuteAsync(AgentCommand.RegisterDevice, default).AsTask());
    }

    private static void CheckRegistrationMenu(SyncSnapshot snapshot)
    {
        var enabled = AgentMenu.Actions(snapshot).Where(x => x.Enabled).Select(x => x.Command);
        Check.That(snapshot.Phase == SyncPhase.CredentialExpired && AgentMenu.StatusText(snapshot).Contains("再登録") &&
            enabled.SequenceEqual([AgentCommand.RegisterDevice, AgentCommand.ShowStatus, AgentCommand.OpenWeb]),
            "Missing credentials allow re-registration immediately, with sending and collection stopped.");
    }

    private static JsonNode Progress(Fixture f)
    {
        var state = JsonNode.Parse(File.ReadAllText(f.StateFile.FullName))!.AsObject();
        state.Remove("phase");
        return state;
    }

    private static async Task RecoverAsync(bool keepPending)
    {
        using var f = new Fixture();
        SyncSnapshot initial;
        await using (var running = await f.WithPendingAsync())
        {
            f.Hub.Next(HttpStatusCode.OK, keepPending ? Check.Example("reply-validation").GetProperty("partial")
                : f.Retry.GetProperty("response"));
            await running.SendAsync();
            initial = running.Snapshot;
        }
        Check.That(initial.PendingCount == (keepPending ? 2 : 0) && initial.LastSuccessfulSync.HasValue, "Seed durable progress.");
        var progress = Progress(f);
        await using (var present = await f.OpenAsync())
            Check.That(present.Snapshot == initial, "Existing credential preserves the running state.");
        f.Platform.Current = null;
        await using (var missing = await f.OpenAsync(register: _ => ValueTask.CompletedTask))
        {
            CheckRegistrationMenu(missing.Snapshot);
            Check.That(missing.Snapshot == (initial with { Phase = SyncPhase.CredentialExpired }), "Startup preserves progress.");
            await missing.ExecuteAsync(AgentCommand.RegisterDevice, default); // No credential returned.
            CheckRegistrationMenu(missing.Snapshot);
            await Check.ThrowsAsync<InvalidOperationException>(() => missing.ExecuteAsync(AgentCommand.Start, default).AsTask());
            await missing.CollectAsync(FileInput.Approved);
            await missing.SendAsync();
        }
        await using (var failed = await f.OpenAsync(register: _ => throw new IOException("Registration unavailable.")))
        {
            await Check.ThrowsAsync<IOException>(() => failed.ExecuteAsync(AgentCommand.RegisterDevice, default).AsTask());
            CheckRegistrationMenu(failed.Snapshot);
        }
        using var cancel = new CancellationTokenSource();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using (var interrupted = await f.OpenAsync(register: async token =>
        {
            await f.Platform.SaveAsync(f.Device, Platform.TestCredential, token);
            entered.SetResult();
            await release.Task;
        }))
        {
            var attempt = interrupted.ExecuteAsync(AgentCommand.RegisterDevice, cancel.Token).AsTask();
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
            Check.That(interrupted.Snapshot.Phase == SyncPhase.Registering, "Show registration in progress.");
            cancel.Cancel();
            release.SetResult();
            await Check.ThrowsAsync<OperationCanceledException>(() => attempt);
            CheckRegistrationMenu(interrupted.Snapshot);
        }
        await using (var success = await f.OpenAsync())
        {
            CheckRegistrationMenu(success.Snapshot); // The interrupted callback left a credential in the store.
            await success.ExecuteAsync(AgentCommand.RegisterDevice, default);
            Check.That(success.Snapshot == (initial with { Phase = SyncPhase.Stopped }), "Registration completes stopped.");
        }
        Check.That(JsonNode.DeepEquals(progress, Progress(f)) && f.Hub.Requests.Count == 1 && f.Input.Probes == 1,
            "Credential recovery preserves all durable fields and performs no collection or transmission.");
        await using var ready = await f.OpenAsync();
        Check.That(ready.Snapshot.Phase == SyncPhase.Stopped &&
            AgentMenu.Actions(ready.Snapshot).Single(a => a.Command == AgentCommand.Start).Enabled, "Explicit start after reopening.");
        f.Hub.Next(HttpStatusCode.OK, f.Retry.GetProperty("response"));
        await ready.ExecuteAsync(AgentCommand.Start, default);
        if (keepPending)
            Check.That(JsonNode.DeepEquals(progress["pending"], JsonNode.Parse(f.Hub.Requests[^1].GetProperty("events").GetRawText())),
                "Deliver exactly the durable unsent suffix after registration.");
        f.Input.Files[f.Input.Identity].Add(new(InputKind.WorkActivity, DateTimeOffset.UnixEpoch));
        await ready.CollectAsync(FileInput.Approved);
        f.Hub.Next(HttpStatusCode.OK, JsonSerializer.SerializeToElement(new { protocolVersion = 1, deviceId = f.Device, receivedThrough = 4 }));
        await ready.SendAsync();
        var next = f.Hub.Requests[^1].GetProperty("events");
        Check.That(next.GetArrayLength() == 1 && next[0].GetProperty("position").GetInt64() == 4 &&
            ready.Snapshot.PendingCount == 0, "Continue at the prior read offset and allocate the next device position.");
    }
}
