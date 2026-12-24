using System.Text.Json;
using ProjectManagement.Agent.Contracts;

static void Check(bool condition, string expectation)
{
    if (!condition) throw new InvalidOperationException(expectation);
}

static JsonElement Example(string name) => JsonSerializer.Deserialize<JsonElement>(
    File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "examples", name + ".json")));

static void Menu(SyncSnapshot state, string text, params AgentCommand[] enabled)
{
    var actions = AgentMenu.Actions(state);
    Check(actions.Select(x => x.Command).Order().SequenceEqual(Enum.GetValues<AgentCommand>().Order()),
        "Every command appears once");
    Check(actions.All(x => !string.IsNullOrWhiteSpace(x.Label)), "Every action has a label");
    var expected = enabled.Append(AgentCommand.ShowStatus).Append(AgentCommand.OpenWeb).Order();
    Check(actions.Where(x => x.Enabled).Select(x => x.Command).Order().SequenceEqual(expected), text);
    Check(AgentMenu.StatusText(state).Contains(text), text);
}

var retry = Example("retry");
var source = retry.GetProperty("request");
var agent = new MockAgent(source.GetProperty("deviceId").GetString()!,
    source.GetProperty("events").GetArrayLength());
IAgentControl control = agent;
var token = CancellationToken.None;
var syncTime = new DateTimeOffset(2025, 12, 1, 10, 0, 0, TimeSpan.Zero);
Menu(control.Snapshot, "端末未登録", AgentCommand.RegisterDevice);
await control.ExecuteAsync(AgentCommand.ShowStatus, token);
await control.ExecuteAsync(AgentCommand.OpenWeb, token);
Check(control.Snapshot.Phase == SyncPhase.Unregistered, "Inspection leaves sync state intact");
await control.ExecuteAsync(AgentCommand.RegisterDevice, token);
Menu(control.Snapshot, "端末を登録中");
agent.RegistrationSucceeded();
Menu(control.Snapshot, "同期停止中", AgentCommand.Start);
await control.ExecuteAsync(AgentCommand.Start, token);
Menu(control.Snapshot, "同期中", AgentCommand.Stop);
agent.Disconnect();
Menu(control.Snapshot, "通信切断・再送待ち", AgentCommand.Retry, AgentCommand.Stop);
Check(AgentMenu.StatusText(control.Snapshot).Contains("未送信 3 件 / 最終同期 未実施"), "No receipt on disconnect");
await control.ExecuteAsync(AgentCommand.Stop, token);
Menu(control.Snapshot, "同期停止中", AgentCommand.Start);
await control.ExecuteAsync(AgentCommand.Start, token);
agent.Disconnect();
await control.ExecuteAsync(AgentCommand.Retry, token);
agent.Reply(retry.GetProperty("response"), syncTime);
Menu(control.Snapshot, "未送信 0 件", AgentCommand.Stop);
var synced = control.Snapshot;
agent.Reply(Example("reordered").GetProperty("gapResponse"), syncTime.AddMinutes(1));
Check(control.Snapshot == synced, "A late receipt cannot rewind progress");
Check(AgentMenu.StatusText(synced).Contains("2025-12-01 10:00:00 UTC"), "Last successful sync is visible");

var failure = new MockAgent(agent.DeviceId, 3);
await failure.ExecuteAsync(AgentCommand.RegisterDevice, token);
failure.RegistrationSucceeded();
await failure.ExecuteAsync(AgentCommand.Start, token);
failure.Reply(Example("expired").GetProperty("response"), syncTime);
Menu(failure.Snapshot, "資格情報が失効", AgentCommand.RegisterDevice);
Check(AgentMenu.Actions(failure.Snapshot).Single(x => x.Command == AgentCommand.RegisterDevice).Label == "端末を再登録",
    "Expired registration offers re-registration");
try
{
    await failure.ExecuteAsync(AgentCommand.Retry, token);
    throw new Exception("Retry after expiry must be rejected");
}
catch (InvalidOperationException) { }
await failure.ExecuteAsync(AgentCommand.RegisterDevice, token);
failure.RegistrationSucceeded();
await failure.ExecuteAsync(AgentCommand.Start, token);
failure.Reply(Example("old-version").GetProperty("response"), syncTime);
Menu(failure.Snapshot, "更新が必要");
Check(failure.Snapshot.PendingCount == 3 && failure.Snapshot.LastSuccessfulSync is null, "Errors keep the outbox");
var replies = Example("reply-validation");
var later = syncTime.AddMinutes(1);
var receiver = new MockAgent(agent.DeviceId, 3);
await receiver.ExecuteAsync(AgentCommand.RegisterDevice, token);
receiver.RegistrationSucceeded();
await receiver.ExecuteAsync(AgentCommand.Start, token);
receiver.Reply(replies.GetProperty("partial"), syncTime);
var partial = new SyncSnapshot(SyncPhase.Running, 2, syncTime);
Check(receiver.Snapshot == partial, "First receipt advances to position 1");

// These fractions round to integers in binary64 and decimal. Keep their original JSON for the exact check.
var almostTwo = JsonSerializer.Deserialize<JsonElement>(
    """{"protocolVersion":1,"deviceId":"demo-device","receivedThrough":2.00000000000000000000000000000001}""");
var almostV1 = JsonSerializer.Deserialize<JsonElement>(
    """{"protocolVersion":0.99999999999999999999999999999999,"code":"credentialExpired"}""");
var ignored = replies.GetProperty("ignoredReceipts").EnumerateArray()
    .Concat(replies.GetProperty("invalid").EnumerateArray())
    .Append(Example("invalid").GetProperty("response"))
    .Append(Example("conflict").GetProperty("response"))
    .Append(almostTwo)
    .Append(almostV1);
foreach (var reply in ignored)
{
    receiver.Reply(reply, later);
    Check(receiver.Snapshot == partial, $"Ignored reply changed the snapshot: {reply.GetRawText()}");
}
var pending = partial.PendingCount;
foreach (var reply in replies.GetProperty("advancing").EnumerateArray())
{
    receiver.Reply(reply, later);
    pending--;
    Check(receiver.Snapshot == new SyncSnapshot(SyncPhase.Running, pending, later), reply.GetRawText());
}
Check(pending == 0, "All three events were acknowledged");
Console.WriteLine("Headless menu checks passed.");

sealed class MockAgent(string deviceId, int eventCount) : IAgentControl
{
    public string DeviceId { get; } = deviceId;
    public SyncSnapshot Snapshot { get; private set; } = new(SyncPhase.Unregistered, eventCount, null);

    public ValueTask ExecuteAsync(AgentCommand command, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        Snapshot = AgentMenu.ApplyCommand(Snapshot, command);
        return ValueTask.CompletedTask;
    }

    public void RegistrationSucceeded() => Snapshot = Snapshot with { Phase = SyncPhase.Stopped };
    public void Disconnect() => Snapshot = Snapshot with { Phase = SyncPhase.WaitingToRetry };

    public void Reply(JsonElement reply, DateTimeOffset receivedAt)
    {
        if (reply.ValueKind != JsonValueKind.Object ||
            !TryReadPositiveInteger(reply, "protocolVersion", 1, out _)) return;

        if (reply.TryGetProperty("code", out var code))
        {
            if (reply.GetPropertyCount() != 2 || code.ValueKind != JsonValueKind.String) return;
            if (code.ValueEquals("credentialExpired"))
                Snapshot = Snapshot with { Phase = SyncPhase.CredentialExpired };
            else if (code.ValueEquals("unsupportedVersion"))
                Snapshot = Snapshot with { Phase = SyncPhase.UpdateRequired };
            return;
        }

        if (reply.GetPropertyCount() != 3 ||
            !reply.TryGetProperty("deviceId", out var device) || device.ValueKind != JsonValueKind.String ||
            !device.ValueEquals(DeviceId) ||
            !TryReadPositiveInteger(reply, "receivedThrough", eventCount, out var through) ||
            through <= eventCount - Snapshot.PendingCount) return;

        Snapshot = Snapshot with { PendingCount = eventCount - through, LastSuccessfulSync = receivedAt };
    }

    private static bool TryReadPositiveInteger(JsonElement reply, string property, int maximum, out int value)
    {
        value = 0;
        if (!reply.TryGetProperty(property, out var number) || number.ValueKind != JsonValueKind.Number ||
            !number.TryGetDecimal(out var candidate) || candidate < 1 || candidate > maximum) return false;

        // Decimal conversion can round a long fraction. Compare the original JSON number exactly.
        value = (int)candidate;
        return JsonElement.DeepEquals(number, JsonSerializer.SerializeToElement(value));
    }
}
