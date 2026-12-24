using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Sync;

// All fields belong to one commit, including offsets of records filtered out locally.
internal sealed record QueueState(string DeviceId, SyncPhase Phase, long Confirmed, DeviceEvent[] Pending,
    Dictionary<string, long> Sha256Offsets, DateTimeOffset? LastSuccess)
{
    public long Highest => Confirmed + Pending.LongLength;
}

internal sealed class DeviceQueue : IDisposable
{
    private readonly FileStream lease;
    private readonly string stateFile;
    public QueueState State { get; private set; }

    private static readonly Encoding IdentityEncoding = new UTF8Encoding(false, throwOnInvalidBytes: true);

    // sha256Offsets keys are uppercase hex SHA-256 over the exact UTF-8 generation identity.
    internal static string OffsetKey(string identity) =>
        Convert.ToHexString(SHA256.HashData(IdentityEncoding.GetBytes(identity)));

    private DeviceQueue(FileStream lease, string stateFile, QueueState state)
    {
        this.lease = lease;
        this.stateFile = stateFile;
        State = state;
    }

    public static async Task<DeviceQueue> OpenAsync(string directory, string deviceId,
        IDeviceCredentialStore credentials, CancellationToken cancellationToken)
    {
        // Hex also distinguishes IDs differing only in case on case-insensitive filesystems.
        var folder = Directory.CreateDirectory(Path.Combine(directory, Convert.ToHexString(Encoding.ASCII.GetBytes(deviceId))));
        var stateFile = Path.Combine(folder.FullName, "queue.json");
        var lease = new FileStream(Path.Combine(folder.FullName, "queue.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        try
        {
            var saved = ReadState(stateFile, out var migrated);
            var credential = await credentials.ReadAsync(deviceId, cancellationToken);
            var hasCredential = !string.IsNullOrEmpty(credential);
            var state = saved ?? new QueueState(deviceId, hasCredential ? SyncPhase.Stopped : SyncPhase.Unregistered,
                0, [], [], null);
            Validate(state, deviceId);
            if (!hasCredential && state.Phase is SyncPhase.Running or SyncPhase.WaitingToRetry or SyncPhase.Stopped)
                state = state with { Phase = SyncPhase.CredentialExpired };

            cancellationToken.ThrowIfCancellationRequested();
            var queue = new DeviceQueue(lease, stateFile, state);
            if (migrated || !ReferenceEquals(saved, state)) queue.Save(state);
            return queue;
        }
        catch
        {
            lease.Dispose();
            throw;
        }
    }

    private static QueueState? ReadState(string stateFile, out bool migrated)
    {
        migrated = false;
        try
        {
            using var stream = File.OpenRead(stateFile);
            var fields = JsonSerializer.Deserialize<JsonObject>(stream, StorageOptions) ??
                throw new InvalidDataException("Missing device queue.");
            // The distinct required field also makes old readers refuse the new format.
            if (fields.Remove("offsets", out var legacy))
            {
                var offsets = legacy?.Deserialize<Dictionary<string, long>>(StorageOptions);
                if (offsets == null || offsets.ContainsKey("") || fields.ContainsKey("sha256Offsets"))
                    throw new InvalidDataException("Invalid legacy offsets.");
                // Even a legacy identity that looks like a digest is still an original identity.
                fields["sha256Offsets"] = JsonSerializer.SerializeToNode(
                    offsets.ToDictionary(entry => OffsetKey(entry.Key), entry => entry.Value));
                migrated = true;
            }
            return fields.Deserialize<QueueState>(StorageOptions) ?? throw new InvalidDataException("Missing device queue.");
        }
        catch (FileNotFoundException) { return null; }
    }

    private static readonly JsonSerializerOptions StorageOptions = new(Protocol.Json)
    {
        RespectRequiredConstructorParameters = true,
        RespectNullableAnnotations = true,
        IgnoreReadOnlyProperties = true
    };

    private static void Validate(QueueState state, string deviceId)
    {
        if (state.DeviceId != deviceId || !Enum.IsDefined(state.Phase) ||
            state.Confirmed < 0 || state.Confirmed > Protocol.MaxPosition - state.Pending.LongLength ||
            state.Sha256Offsets.Any(x => x.Value < 0 || x.Key.Length != 64 || !x.Key.All(char.IsAsciiHexDigitUpper)))
            throw new InvalidDataException("Invalid device queue.");

        long position = state.Confirmed;
        var ids = new HashSet<string>();
        foreach (var item in state.Pending)
        {
            if (item is null || item.Position != ++position || !Protocol.IsIdentifier(item.EventId) ||
                !ids.Add(item.EventId) || !Protocol.IsTimestamp(item.CapturedAt))
                throw new InvalidDataException("Invalid pending event.");
        }
    }

    public void Save(QueueState next)
    {
        var temp = stateFile + ".new";
        using (var stream = new FileStream(temp, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            JsonSerializer.Serialize(stream, next, StorageOptions);
            stream.Flush(flushToDisk: true);
        }
        File.Move(temp, stateFile, overwrite: true);
        State = next;
    }

    public void Dispose() => lease.Dispose();
}
