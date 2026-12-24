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
agent.Reply(retry.GetProperty("response"));
Menu(control.Snapshot, "未送信 0 件", AgentCommand.Stop);
var synced = control.Snapshot;
agent.Reply(Example("reordered").GetProperty("gapResponse"));
Check(control.Snapshot == synced, "A late receipt cannot rewind progress");
Check(AgentMenu.StatusText(synced).Contains("2025-12-01 10:00:00 UTC"), "Last successful sync is visible");

var failure = new MockAgent(agent.DeviceId, 3);
await failure.ExecuteAsync(AgentCommand.RegisterDevice, token);
failure.RegistrationSucceeded();
await failure.ExecuteAsync(AgentCommand.Start, token);
failure.Reply(Example("expired").GetProperty("response"));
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
failure.Reply(Example("old-version").GetProperty("response"));
Menu(failure.Snapshot, "更新が必要");
Check(failure.Snapshot.PendingCount == 3 && failure.Snapshot.LastSuccessfulSync is null, "Errors keep the outbox");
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

    public void Reply(JsonElement reply)
    {
        if (reply.TryGetProperty("code", out var error))
        {
            Snapshot = Snapshot with
            {
                Phase = error.GetString() switch
                {
                    "credentialExpired" => SyncPhase.CredentialExpired,
                    "unsupportedVersion" => SyncPhase.UpdateRequired,
                    _ => throw new ArgumentException("Unexpected mock response")
                }
            };
            return;
        }
        var through = reply.GetProperty("receivedThrough").GetInt64();
        if (reply.GetProperty("protocolVersion").GetInt32() != 1 ||
            reply.GetProperty("deviceId").GetString() != DeviceId ||
            through <= eventCount - Snapshot.PendingCount || through > eventCount) return;
        Snapshot = Snapshot with
        {
            PendingCount = eventCount - through,
            LastSuccessfulSync = DateTimeOffset.Parse("2025-12-01T10:00:00Z")
        };
    }
}
