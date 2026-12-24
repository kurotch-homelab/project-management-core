using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Sync;

static class CursorChecks
{
    private const string LeftName = "local-left.activity";
    private const string RightName = "local-right.activity";
    // A legacy opaque ID can already look like a digest.
    private static readonly string OpaqueId = new('A', 64);
    private static readonly string[] LocalMarkers = [LeftName, RightName, OpaqueId, DiskInput.Content, Platform.TestCredential];

    internal static async Task RunAsync()
    {
        var stdout = Console.Out;
        var stderr = Console.Error;
        using var log = new StringWriter();
        try
        {
            Console.SetOut(log);
            Console.SetError(log);
            await ExerciseAsync(legacy: false);
            await ExerciseAsync(legacy: true);
        }
        finally
        {
            Console.SetOut(stdout);
            Console.SetError(stderr);
        }
        CheckPrivate(log.ToString());
    }

    private static void CheckPrivate(string text) =>
        Check.That(LocalMarkers.All(marker => !text.Contains(marker, StringComparison.Ordinal)),
            "Local path, source identity, contents and credential must stay out of queue, body and logs.");

    private static JsonObject State(Fixture f) => JsonNode.Parse(File.ReadAllText(f.StateFile.FullName))!.AsObject();

    private static void Inspect(Fixture f)
    {
        foreach (var file in f.StateFile.Directory!.GetFiles())
        {
            if (file.Name == "queue.lock") Check.That(file.Length == 0, "The active lease file has no payload.");
            else CheckPrivate(File.ReadAllText(file.FullName));
        }
        foreach (var request in f.Hub.Requests) CheckPrivate(request.GetRawText());
    }

    private static async Task ExerciseAsync(bool legacy)
    {
        using var f = new Fixture();
        var inputDirectory = f.Directory.CreateSubdirectory("inputs");
        string left = Path.Combine(inputDirectory.FullName, LeftName), right = Path.Combine(inputDirectory.FullName, RightName);
        var firstId = left + ":generation-1";
        var reader = new DiskInput();
        reader.Ids[left] = firstId;
        reader.Ids[right] = OpaqueId;
        DiskInput.Append(left, 1);
        DiskInput.Append(left, 2, localOnly: true);
        DiskInput.Append(right, 3);
        Task<DeviceSync> Open() => f.OpenAsync(reader: reader, paths: [left, right]);

        await using (var first = await Open())
        {
            await first.ExecuteAsync(AgentCommand.Start, default);
            await first.CollectAsync(left);
            await first.CollectAsync(right);
            Inspect(f);
            f.Hub.Next(HttpStatusCode.OK, Check.Example("reply-validation").GetProperty("partial"));
            await first.SendAsync();
            Check.That(first.Snapshot.PendingCount == 1, "Seed a partial receipt across two inputs.");
            Inspect(f);
        }
        var before = State(f);
        const string opaqueKey = "D53EDA7A637C99CC7FB566D96E9FA109BF15C478410A3F5EB4D4C4E26CD081F6";
        Check.That(!before.ContainsKey("offsets") && (long?)before["sha256Offsets"]?[opaqueKey] == 1,
            "Use stable UTF-8 digest keys and omit the legacy reader's required raw-offset field.");
        if (legacy)
        {
            // The unversioned queue stored the original two identities as property names.
            var old = before.DeepClone().AsObject();
            old.Remove("sha256Offsets");
            old["offsets"] = new JsonObject { [firstId] = 2, [OpaqueId] = 1 };
            var oldJson = old.ToJsonString();
            File.WriteAllText(f.StateFile.FullName, oldJson);
            var obstruction = Directory.CreateDirectory(f.StateFile.FullName + ".new");
            try
            {
                await using var unexpected = await Open();
                throw new InvalidOperationException("Migration must report its write failure.");
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            Check.That(File.ReadAllText(f.StateFile.FullName) == oldJson, "Failed migration retains the whole legacy commit.");
            obstruction.Delete();
        }
        await using (var recovered = await Open())
        {
            Check.That(JsonNode.DeepEquals(before, State(f)), "Opening preserves every event, receipt, timestamp and cursor.");
            Inspect(f);
            await recovered.CollectAsync(left);
            await recovered.CollectAsync(right);
            Check.That(reader.Reads.SequenceEqual([0L, 0L, 2L, 1L]) && recovered.Snapshot.PendingCount == 1,
                "Resume both generations at their saved offsets, including the filtered record.");
            DiskInput.Append(left, 4);
            using (var unavailable = new FileStream(left, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                await Check.ThrowsAsync<IOException>(() => recovered.CollectAsync(left));
            var obstruction = Directory.CreateDirectory(f.StateFile.FullName + ".new");
            try
            {
                await recovered.CollectAsync(left);
                throw new InvalidOperationException("Collection must report its write failure.");
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            obstruction.Delete();
            Check.That(JsonNode.DeepEquals(before, State(f)) && recovered.Snapshot.PendingCount == 1,
                "Failed source read or queue write leaves the event and read offset untouched.");
        }
        await using (var running = await Open())
        {
            await running.CollectAsync(left); // Append to the original generation after reopening.
            File.Move(left, left + ".saved");
            reader.Ids[left] = left + ":generation-2";
            DiskInput.Append(left, 5);
            await running.CollectAsync(left);
            File.Move(left + ".saved", left, overwrite: true);
            reader.Ids[left] = firstId;
            await running.CollectAsync(left); // Restored generation was already consumed.
            DiskInput.Append(right, 6);
            await running.CollectAsync(right);
            Check.That(running.Snapshot.PendingCount == 4, "Replacement, restoration and second input preserve distinct cursors.");
            Inspect(f);
            f.Hub.Next(HttpStatusCode.OK, JsonSerializer.SerializeToElement(new { protocolVersion = 1, deviceId = f.Device, receivedThrough = 5 }));
            await running.SendAsync();
            var events = f.Hub.Requests[^1].GetProperty("events").EnumerateArray().ToArray();
            Check.That(JsonElement.DeepEquals(events[0], f.Hub.Requests[0].GetProperty("events")[1]) &&
                events.Select(e => e.GetProperty("position").GetInt32()).SequenceEqual([2, 3, 4, 5]) &&
                events.Select(e => e.GetProperty("capturedAt").GetDateTimeOffset().Second).SequenceEqual([3, 4, 5, 6]) &&
                running.Snapshot.PendingCount == 0, "Retry the pending suffix and deliver every new activity once.");
            Inspect(f);
        }
        await using var finished = await Open();
        await finished.CollectAsync(left);
        await finished.CollectAsync(right);
        Check.That(reader.Reads.TakeLast(2).SequenceEqual([3L, 2L]) && finished.Snapshot.PendingCount == 0,
            "After acknowledgement and restart, both inputs continue from their durable ends.");
        Inspect(f);
    }

    // Fixed-width synthetic records make the requested offset directly seekable on disk.
    private sealed class DiskInput : IInputReader
    {
        public const string Content = "synthetic-local-description";
        private const string Timestamp = "yyyy-MM-dd'T'HH:mm:ss'Z'";
        public readonly Dictionary<string, string> Ids = [];
        public readonly List<long> Reads = [];

        public static void Append(string path, int second, bool localOnly = false)
        {
            var time = DateTime.UnixEpoch.AddSeconds(second).ToString(Timestamp, CultureInfo.InvariantCulture);
            File.AppendAllText(path, $"{time}|{(localOnly ? "L" : "W")}|{Content}\n", Encoding.ASCII);
        }

        public ValueTask<string?> IdentifyAsync(string path, CancellationToken token) =>
            ValueTask.FromResult(Ids.GetValueOrDefault(path));

        public ValueTask<IReadOnlyList<InputRecord>> ReadAsync(string path, string identity, long offset, CancellationToken token)
        {
            if (Ids[path] != identity) return ValueTask.FromResult<IReadOnlyList<InputRecord>>([]);
            using var stream = File.OpenRead(path);
            stream.Position = checked(offset * (20 + 3 + Content.Length + 1));
            Reads.Add(offset);
            using var reader = new StreamReader(stream, Encoding.ASCII);
            var records = new List<InputRecord>();
            while (reader.ReadLine() is { } line)
            {
                var kind = line[21] == 'W' ? InputKind.WorkActivity : InputKind.LocalOnly;
                records.Add(new(kind, DateTimeOffset.ParseExact(line[..20], Timestamp,
                    CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal)));
            }
            return ValueTask.FromResult<IReadOnlyList<InputRecord>>(records);
        }
    }
}
