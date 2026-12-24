using System.Globalization;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Sync;

/// <summary>One registered device and its durable outbox. The host supplies consent, inputs and transport.</summary>
public sealed class DeviceSync : IAgentControl, IAsyncDisposable
{
    private readonly DeviceQueue queue;
    private readonly HashSet<string> allowedPaths;
    private readonly IInputReader inputs;
    private readonly IDeviceCredentialStore credentials;
    private readonly HttpClient hub;
    private readonly IWebLauncher web;
    private readonly Func<CancellationToken, ValueTask> register;
    private readonly Func<string> newEventId;
    private readonly SemaphoreSlim gate = new(1);
    private volatile SyncSnapshot snapshot;
    private CancellationTokenSource? sending;
    private bool disposed;

    private DeviceSync(DeviceQueue queue, HashSet<string> allowedPaths, IInputReader inputs,
        IDeviceCredentialStore credentials, HttpClient hub, IWebLauncher web,
        Func<CancellationToken, ValueTask> register, Func<string> newEventId)
    {
        this.queue = queue;
        this.allowedPaths = allowedPaths;
        this.inputs = inputs;
        this.credentials = credentials;
        this.hub = hub;
        this.web = web;
        this.register = register;
        this.newEventId = newEventId;
        snapshot = ToSnapshot(queue.State);
    }

    /// <summary>
    /// Use a dedicated writable state directory. The registration callback provisions the same device
    /// through the credential store. An optional event ID factory must return unique v1 identifiers.
    /// </summary>
    public static async Task<DeviceSync> OpenAsync(string directory, string deviceId, IEnumerable<string> allowedPaths,
        IInputReader inputs, IDeviceCredentialStore credentials, HttpClient hub, IWebLauncher web,
        Func<CancellationToken, ValueTask> register, Func<string>? newEventId = null,
        CancellationToken cancellationToken = default)
    {
        if (!Protocol.IsIdentifier(deviceId)) throw new ArgumentException("Invalid device identifier.", nameof(deviceId));
        var approved = allowedPaths.ToHashSet(StringComparer.Ordinal);
        var queue = await DeviceQueue.OpenAsync(directory, deviceId, credentials, cancellationToken);
        return new(queue, approved, inputs, credentials, hub, web,
            register, newEventId ?? (() => Guid.NewGuid().ToString("N")));
    }

    public SyncSnapshot Snapshot => snapshot;

    private static SyncSnapshot ToSnapshot(QueueState state) => new(state.Phase, state.Pending.LongLength, state.LastSuccess);

    private void Save(QueueState next)
    {
        queue.Save(next);
        snapshot = ToSnapshot(next);
    }

    /// <summary>Read the next portion of an approved input. Local-only records advance only its local cursor.</summary>
    public async Task CollectAsync(string path, CancellationToken cancellationToken = default)
    {
        await gate.WaitAsync(cancellationToken);
        try
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            var state = queue.State;
            if (!allowedPaths.Contains(path) || state.Phase is not (SyncPhase.Running or SyncPhase.WaitingToRetry)) return;
            var identity = await inputs.IdentifyAsync(path, cancellationToken);
            if (string.IsNullOrEmpty(identity)) return;
            var key = DeviceQueue.OffsetKey(identity);
            var offset = state.Sha256Offsets.GetValueOrDefault(key);
            var records = await inputs.ReadAsync(path, identity, offset, cancellationToken);
            if (records.Count == 0) return;

            var pending = state.Pending.ToList();
            var ids = state.Pending.Select(e => e.EventId).ToHashSet(StringComparer.Ordinal);
            var position = state.Highest;
            foreach (var record in records)
            {
                if (record.Kind != InputKind.WorkActivity) continue;
                var id = newEventId();
                if (!Protocol.IsIdentifier(id) || !ids.Add(id) || ++position > Protocol.MaxPosition)
                    throw new InvalidOperationException("Cannot allocate a v1 event.");
                pending.Add(new(id, position, record.CapturedAt.UtcDateTime.ToString(Protocol.Timestamp, CultureInfo.InvariantCulture)));
            }
            var offsets = new Dictionary<string, long>(state.Sha256Offsets) { [key] = checked(offset + records.Count) };
            cancellationToken.ThrowIfCancellationRequested();
            Save(state with { Pending = pending.ToArray(), Sha256Offsets = offsets });
        }
        finally { gate.Release(); }
    }

    public async ValueTask ExecuteAsync(AgentCommand command, CancellationToken cancellationToken)
    {
        await gate.WaitAsync(cancellationToken);
        try
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            var next = AgentMenu.ApplyCommand(snapshot, command);
            switch (command)
            {
                case AgentCommand.ShowStatus: return;
                case AgentCommand.OpenWeb:
                    await web.OpenAsync(cancellationToken);
                    return;
                case AgentCommand.RegisterDevice:
                    snapshot = next;
                    try
                    {
                        await register(cancellationToken);
                        var credential = await credentials.ReadAsync(queue.State.DeviceId, cancellationToken);
                        cancellationToken.ThrowIfCancellationRequested();
                        if (!string.IsNullOrEmpty(credential))
                            Save(queue.State with { Phase = SyncPhase.Stopped });
                    }
                    finally { snapshot = ToSnapshot(queue.State); }
                    return;
                case AgentCommand.Stop:
                    Save(queue.State with { Phase = next.Phase });
                    CancelSend();
                    return;
                default:
                    Save(queue.State with { Phase = next.Phase });
                    break;
            }
        }
        finally { gate.Release(); }

        // Start and Retry both deliver an existing backlog immediately.
        await SendAsync(cancellationToken);
    }

    /// <summary>Send one snapshot of the outbox. The host may collect more events while awaiting the receipt.</summary>
    public async Task SendAsync(CancellationToken cancellationToken = default)
    {
        CancellationTokenSource attempt;
        EventBatch batch;
        string credential;
        await gate.WaitAsync(cancellationToken);
        try
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            var state = queue.State;
            if (state.Phase != SyncPhase.Running || sending != null || state.Pending.Length == 0) return;
            var current = await credentials.ReadAsync(state.DeviceId, cancellationToken);
            if (string.IsNullOrEmpty(current))
            {
                Save(state with { Phase = SyncPhase.CredentialExpired });
                return;
            }
            credential = current;
            batch = new(1, state.DeviceId, state.Pending);
            sending = attempt = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        }
        finally { gate.Release(); }

        using (attempt)
        {
            var reply = new Reply(SyncPhase.WaitingToRetry);
            try
            {
                using var request = new HttpRequestMessage(HttpMethod.Post, "/v1/device-events");
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential);
                request.Content = JsonContent.Create(batch, options: Protocol.Json);
                using var response = await hub.SendAsync(request, attempt.Token);
                var body = await response.Content.ReadAsStringAsync(attempt.Token);
                reply = Protocol.ReadReply(response.StatusCode, body, batch.DeviceId, batch.Events[^1].Position);
            }
            catch (HttpRequestException) { }
            catch (IOException) { }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested) { }
            finally
            {
                await gate.WaitAsync();
                try
                {
                    // Stop/restart can supersede a send even when the transport ignores cancellation.
                    if (sending == attempt)
                    {
                        sending = null;
                        var state = queue.State;
                        if (reply.ReceivedThrough is long through && through > state.Confirmed)
                        {
                            int received = checked((int)(through - state.Confirmed));
                            Save(state with { Pending = state.Pending[received..], Confirmed = through,
                                LastSuccess = DateTimeOffset.UtcNow });
                        }
                        else if (state.Phase != reply.Phase)
                            Save(state with { Phase = reply.Phase });
                    }
                }
                finally { gate.Release(); }
            }
        }
    }

    private void CancelSend()
    {
        var previous = sending;
        sending = null;
        previous?.Cancel();
    }

    public async ValueTask DisposeAsync()
    {
        await gate.WaitAsync();
        try
        {
            if (disposed) return;
            disposed = true;
            CancelSend();
            queue.Dispose();
        }
        finally { gate.Release(); }
    }
}
