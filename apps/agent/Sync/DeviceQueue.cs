using System.Text;
using System.Text.Json;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Sync;

// All fields belong to one commit, including offsets of records filtered out locally.
internal sealed record QueueState(string DeviceId, SyncPhase Phase, long Confirmed, DeviceEvent[] Pending,
    Dictionary<string, long> Offsets, DateTimeOffset? LastSuccess)
{
    public long Highest => Confirmed + Pending.LongLength;
}

internal sealed class DeviceQueue : IDisposable
{
    private readonly FileStream lease;
    private readonly string stateFile;
    public QueueState State { get; private set; }

    public DeviceQueue(string directory, string deviceId, SyncPhase initialPhase)
    {
        // Hex also distinguishes IDs differing only in case on case-insensitive filesystems.
        var folder = Directory.CreateDirectory(Path.Combine(directory, Convert.ToHexString(Encoding.ASCII.GetBytes(deviceId))));
        stateFile = Path.Combine(folder.FullName, "queue.json");
        lease = new(Path.Combine(folder.FullName, "queue.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        try
        {
            try
            {
                using var stream = File.OpenRead(stateFile);
                State = JsonSerializer.Deserialize<QueueState>(stream, StorageOptions) ??
                    throw new InvalidDataException("Missing device queue.");
            }
            catch (FileNotFoundException)
            {
                State = new(deviceId, initialPhase, 0, [], [], null);
                Save(State);
            }
            Validate(State, deviceId);
        }
        catch
        {
            lease.Dispose();
            throw;
        }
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
            state.Offsets.Any(x => x.Key.Length == 0 || x.Value < 0))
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
