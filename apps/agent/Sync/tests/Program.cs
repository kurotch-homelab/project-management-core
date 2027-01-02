using System.Net;
using System.Text.Json;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Sync;

if (args is [ProjectManagement.Agent.Sync.OwnedProcess.HostArgument]) { Environment.ExitCode = await ProjectManagement.Agent.Sync.OwnedProcess.Serve(); return; }
await InterruptedReplay();
await CollectionAndStop();
await FailedQueueWrite();
await ReceiptValidation();
await DelayedReply();
await DeviceErrors();
await RegistrationChecks.RunAsync();
await CursorChecks.RunAsync();
Console.WriteLine("Headless sync checks passed.");

static async Task InterruptedReplay()
{
    using var f = new Fixture();
    var stored = new Dictionary<(string, string), JsonElement>();
    var loseResponse = true;
    f.Hub.Respond = batch =>
    {
        var device = batch.GetProperty("deviceId").GetString()!;
        Check.That(JsonElement.DeepEquals(batch, f.Retry.GetProperty(loseResponse ? "request" : "retry")),
            "Send the shared batch with identical event IDs, positions and capture times.");
        var outbox = f.Directory.GetFiles("queue.json", SearchOption.AllDirectories).Single();
        var durable = JsonSerializer.Deserialize<JsonElement>(File.ReadAllText(outbox.FullName));
        Check.That(JsonElement.DeepEquals(durable.GetProperty("pending"), batch.GetProperty("events")),
            "Every transmitted ID, position and timestamp is already on disk.");
        var events = batch.GetProperty("events").EnumerateArray().ToArray();
        var limit = loseResponse ? f.Retry.GetProperty("disconnectAfter").GetInt32() : events.Length;
        foreach (var item in events.Take(limit))
        {
            var key = (device, item.GetProperty("eventId").GetString()!);
            if (stored.TryGetValue(key, out var previous))
                Check.That(JsonElement.DeepEquals(previous, item), "A replay must match the stored event.");
            stored[key] = item;
        }
        if (loseResponse) throw new HttpRequestException("Response lost.");
        return Task.FromResult(Hub.Reply(HttpStatusCode.OK, f.Retry.GetProperty("response").GetRawText()));
    };

    await using (var first = await f.WithPendingAsync())
    {
        await Check.ThrowsAsync<IOException>(async () => { await using var duplicate = await f.OpenAsync(); });
        await first.SendAsync();
        Check.That(stored.Count == 2 && first.Snapshot == new SyncSnapshot(SyncPhase.WaitingToRetry, 3, null),
            "Two stored at the hub, three pending after the response is lost.");
        Check.That(f.Directory.GetFiles("queue.json", SearchOption.AllDirectories)
            .All(file => !File.ReadAllText(file.FullName).Contains(Platform.TestCredential)), "Outbox must omit credentials.");
    }
    loseResponse = false;
    var expected = f.Retry.GetProperty("expected");
    await using (var restarted = await f.OpenAsync())
    {
        await restarted.CollectAsync(FileInput.Approved);
        await restarted.ExecuteAsync(AgentCommand.Retry, default);
        Check.That(stored.Count == expected.GetProperty("stored").GetInt32() &&
            restarted.Snapshot.PendingCount == expected.GetProperty("pending").GetInt32() &&
            restarted.Snapshot.LastSuccessfulSync.HasValue, "Three stored, zero pending after reopening and replaying.");
    }
    await using var again = await f.OpenAsync();
    await again.CollectAsync(FileInput.Approved);
    await again.SendAsync();
    Check.That(again.Snapshot.LastSuccessfulSync.HasValue && again.Snapshot.PendingCount == 0 &&
        f.Hub.Requests.Count == 2, "Receipt, empty queue and input offset survive another restart.");
}

static async Task CollectionAndStop()
{
    using var f = new Fixture();
    var first = f.Input.Files[f.Input.Identity];
    var time = first[0].CapturedAt;
    first.Clear();
    first.Add(new(InputKind.LocalOnly, time));
    first.Add(new(InputKind.WorkActivity, time.ToOffset(TimeSpan.FromHours(9)).AddMilliseconds(999)));
    await using (var agent = await f.OpenAsync())
    {
        await agent.CollectAsync(FileInput.Approved);
        await agent.ExecuteAsync(AgentCommand.Start, default);
        await agent.CollectAsync("mock/denied.activity");
        Check.That(f.Input.Probes == 0, "Stopped and unapproved inputs never reach the file adapter.");
        await agent.CollectAsync(FileInput.Approved);
        await agent.CollectAsync(FileInput.Approved);
        Check.That(agent.Snapshot.PendingCount == 1, "Filter local-only records and checkpoint both kinds.");
        await agent.SendAsync();
        Check.That(agent.Snapshot.Phase == SyncPhase.WaitingToRetry, "Unavailable transport keeps the queue.");
        await agent.ExecuteAsync(AgentCommand.Stop, default);
        first.Add(new(InputKind.WorkActivity, time.AddMinutes(1)));
        await agent.CollectAsync(FileInput.Approved);
        await agent.SendAsync();
        Check.That(agent.Snapshot.PendingCount == 1 && f.Input.Probes == 2 && f.Hub.Requests.Count == 1,
            "No collection or transmission during a stop.");
    }
    await using var resumed = await f.OpenAsync();
    Check.That(resumed.Snapshot.Phase == SyncPhase.Stopped, "Explicit stop survives restart.");
    var partial = Check.Example("reply-validation").GetProperty("partial");
    f.Hub.Next(HttpStatusCode.OK, partial);
    await resumed.ExecuteAsync(AgentCommand.Start, default);
    Check.That(JsonElement.DeepEquals(f.Hub.Requests[0], f.Hub.Requests[1]), "Resume sends the identical unsent event.");
    Check.That(f.Hub.Requests[1].GetProperty("events")[0].GetProperty("capturedAt").GetString() ==
        "2025-12-01T09:01:00Z", "Serialize capture time in UTC seconds.");
    f.Input.Accessible = false;
    await Check.ThrowsAsync<UnauthorizedAccessException>(() => resumed.CollectAsync(FileInput.Approved));
    f.Input.Accessible = true;
    await resumed.CollectAsync(FileInput.Approved);
    f.Input.Files["fake-file-b"] = [new(InputKind.WorkActivity, time.AddMinutes(2))];
    f.Input.ReplaceOnRead = true;
    await resumed.CollectAsync(FileInput.Approved);
    await resumed.CollectAsync(FileInput.Approved);
    f.Input.Identity = "fake-file-a";
    await resumed.CollectAsync(FileInput.Approved);
    f.Hub.Next(HttpStatusCode.OK, f.Retry.GetProperty("response"));
    await resumed.SendAsync();
    var items = f.Hub.Requests[^1].GetProperty("events").EnumerateArray().ToArray();
    var fixtureEvents = f.Retry.GetProperty("request").GetProperty("events").EnumerateArray().Skip(1);
    Check.That(items.Length == 2 && items.Zip(fixtureEvents).All(p => JsonElement.DeepEquals(p.First, p.Second))
        && resumed.Snapshot.PendingCount == 0, "Permission recovery, file replacement and restoration lose or duplicate no records.");
}

static async Task FailedQueueWrite()
{
    using var f = new Fixture();
    await using (var agent = await f.WithPendingAsync())
    {
        var state = f.Directory.GetFiles("queue.json", SearchOption.AllDirectories).Single();
        var before = File.ReadAllText(state.FullName);
        // Refuse the replacement file while preserving the last durable commit.
        var obstruction = Directory.CreateDirectory(state.FullName + ".new");
        f.Hub.Next(HttpStatusCode.OK, f.Retry.GetProperty("response"));
        try
        {
            await agent.SendAsync();
            throw new InvalidOperationException("Saving the receipt should fail.");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        Check.That(agent.Snapshot.PendingCount == 3 && File.ReadAllText(state.FullName) == before,
            "Failed receipt persistence preserves the previous outbox in memory and on disk.");
        obstruction.Delete();
    }
    await using var resumed = await f.OpenAsync();
    await resumed.SendAsync();
    Check.That(resumed.Snapshot.PendingCount == 0 && JsonElement.DeepEquals(f.Hub.Requests[0], f.Hub.Requests[1]),
        "Reopen and replay the entire batch after a local write failure.");
}

static async Task ReceiptValidation()
{
    using var f = new Fixture();
    await using var agent = await f.WithPendingAsync();
    var replies = Check.Example("reply-validation");
    f.Hub.Next(HttpStatusCode.OK, replies.GetProperty("partial"));
    await agent.SendAsync();
    var previous = agent.Snapshot;
    Check.That(previous.PendingCount == 2 && previous.LastSuccessfulSync.HasValue, "Accept exact integral v1 numbers.");

    async Task Deliver()
    {
        if (agent.Snapshot.Phase == SyncPhase.WaitingToRetry) await agent.ExecuteAsync(AgentCommand.Retry, default);
        else await agent.SendAsync();
    }

    var invalid = replies.GetProperty("ignoredReceipts").EnumerateArray().Concat(replies.GetProperty("invalid").EnumerateArray())
        .Select(r => r.GetRawText()).Append("{").Append("""{"protocolVersion":1,"deviceId":"demo-device","receivedThrough":1,"receivedThrough":3}""");
    foreach (var body in invalid)
    {
        f.Hub.Respond = _ => Task.FromResult(Hub.Reply(HttpStatusCode.OK, body));
        await Deliver();
        Check.That(agent.Snapshot.PendingCount == previous.PendingCount &&
            agent.Snapshot.LastSuccessfulSync == previous.LastSuccessfulSync, "Ignored reply must preserve progress.");
    }
    f.Hub.Next(HttpStatusCode.Unauthorized, f.Retry.GetProperty("response"));
    await Deliver();
    Check.That(agent.Snapshot.PendingCount == 2 && agent.Snapshot.LastSuccessfulSync == previous.LastSuccessfulSync,
        "A receipt body with the wrong HTTP status cannot confirm events.");
    var pending = previous.PendingCount;
    foreach (var receipt in replies.GetProperty("advancing").EnumerateArray())
    {
        f.Hub.Next(HttpStatusCode.OK, receipt);
        await Deliver();
        Check.That(agent.Snapshot.PendingCount == --pending, "Advance only through the confirmed position.");
    }
}

static async Task DelayedReply()
{
    using var f = new Fixture();
    await using var agent = await f.WithPendingAsync();
    var arrived = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var delayed = new TaskCompletionSource<HttpResponseMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
    f.Hub.Respond = _ => { arrived.SetResult(); return delayed.Task; };
    var inFlight = agent.SendAsync();
    await arrived.Task.WaitAsync(TimeSpan.FromSeconds(10));
    f.Input.Files[f.Input.Identity].Add(new(InputKind.WorkActivity, DateTimeOffset.UnixEpoch));
    await agent.CollectAsync(FileInput.Approved);
    // A position allocated during this send is outside its batch.
    delayed.SetResult(Hub.Reply(HttpStatusCode.OK, """{"protocolVersion":1,"deviceId":"demo-device","receivedThrough":4}"""));
    await inFlight;
    Check.That(agent.Snapshot.PendingCount == 4, "A receipt cannot clear an event collected during transmission.");

    var reordered = Check.Example("reordered");
    arrived = new(TaskCreationOptions.RunContinuationsAsynchronously);
    delayed = new(TaskCreationOptions.RunContinuationsAsynchronously);
    var late = agent.ExecuteAsync(AgentCommand.Retry, default).AsTask();
    await arrived.Task.WaitAsync(TimeSpan.FromSeconds(10));
    await agent.ExecuteAsync(AgentCommand.Stop, default);
    f.Hub.Next(HttpStatusCode.OK, reordered.GetProperty("completeResponse"));
    await agent.ExecuteAsync(AgentCommand.Start, default);
    var latest = agent.Snapshot;
    delayed.SetResult(Hub.Reply(HttpStatusCode.OK, reordered.GetProperty("gapResponse").GetRawText()));
    await late;
    Check.That(agent.Snapshot == latest && latest.PendingCount == 1, "Late response from stopped send cannot rewind progress.");
    f.Hub.Next(HttpStatusCode.OK, reordered.GetProperty("gapResponse"));
    await agent.SendAsync();
    Check.That(agent.Snapshot == latest, "A lower receipt after a higher receipt leaves the new event pending.");
}

static async Task DeviceErrors()
{
    foreach (var (example, status, phase) in new[] {
        ("expired", HttpStatusCode.Unauthorized, SyncPhase.CredentialExpired),
        ("old-version", HttpStatusCode.UnprocessableEntity, SyncPhase.UpdateRequired),
        ("invalid", HttpStatusCode.BadRequest, SyncPhase.Stopped),
        ("conflict", HttpStatusCode.Conflict, SyncPhase.Stopped) })
    {
        using var f = new Fixture();
        await using (var agent = await f.WithPendingAsync())
        {
            f.Hub.Next(status, Check.Example(example).GetProperty("response"));
            await agent.SendAsync();
        }
        await using var reopened = await f.OpenAsync();
        await reopened.SendAsync();
        Check.That(reopened.Snapshot == new SyncSnapshot(phase, 3, null) && f.Hub.Requests.Count == 1,
            "Failure persists, retains pending events and halts transmission.");
        if (phase == SyncPhase.CredentialExpired)
        {
            await reopened.ExecuteAsync(AgentCommand.RegisterDevice, default);
            f.Hub.Next(HttpStatusCode.OK, f.Retry.GetProperty("response"));
            await reopened.ExecuteAsync(AgentCommand.Start, default);
            Check.That(reopened.Snapshot.PendingCount == 0 && JsonElement.DeepEquals(f.Hub.Requests[0], f.Hub.Requests[1]),
                "Re-registration of the same device preserves its allocated positions.");
        }
        await using var other = await f.OpenAsync(f.Device.ToUpperInvariant());
        Check.That(other.Snapshot == new SyncSnapshot(SyncPhase.Stopped, 0, null), "Distinct device IDs have independent queues.");
    }
}
