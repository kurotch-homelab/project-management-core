using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Sync;

namespace ProjectManagement.Agent.Desktop;

// Sync knows only this logical slot. The OS vault holds the user's path and selected generation.
internal sealed class ApprovedInput(IDeviceCredentialStore vault, string account, string directory, Func<SafeFileHandle, string> identify)
    : IInputReader
{
    internal const string Slot = "selected-activity";
    private sealed record Selection(string Path, string Identity);
    private Selection? selection;
    internal bool HasSelection => selection != null;

    // An empty, per-profile marker is armed before a grant becomes usable. It survives a
    // failed vault delete or an interrupted session without storing a path or identity.
    private readonly string marker = Path.Combine(directory, "input-session");
    private bool armed;
    internal bool RemovalPending { get; private set; }

    private void Arm()
    {
        if (armed) return;
        using var file = new FileStream(marker, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        file.Flush(flushToDisk: true);
        armed = true;
    }

    internal void EndSession()
    {
        if (!armed || RemovalPending) return;
        File.Delete(marker);
        armed = false;
    }

    internal async Task RestoreAsync(CancellationToken token)
    {
        try { File.GetAttributes(marker); }
        catch (FileNotFoundException) { await RestoreGrantAsync(token); return; }
        armed = true;
        RemovalPending = true;
    }

    private async Task RestoreGrantAsync(CancellationToken token)
    {
        Arm();
        var saved = await vault.ReadAsync(account, token);
        if (saved == null) { EndSession(); return; }
        var restored = JsonSerializer.Deserialize<Selection>(saved);
        if (restored == null || !IsActivityPath(restored.Path) || string.IsNullOrEmpty(restored.Identity))
            throw new InvalidDataException("Select the input again.");
        if (restored.Identity.StartsWith("win-", StringComparison.Ordinal)) throw new LegacySelectionException();
        selection = restored;
    }

    internal void RequestRemoval()
    {
        selection = null;
        RemovalPending = true;
    }

    internal async Task RemoveAsync(CancellationToken token)
    {
        Arm();
        await vault.DeleteAsync(account, token);
        File.Delete(marker);
        armed = false;
        RemovalPending = false;
    }

    internal async Task SelectAsync(string path, CancellationToken token)
    {
        if (RemovalPending) throw new InvalidOperationException("Complete pending removal first.");
        if (!IsActivityPath(path)) throw new InvalidDataException("Select an activity file.");
        using var file = Open(path);
        var identity = identify(file.SafeFileHandle);
        if (string.IsNullOrEmpty(identity)) throw new InvalidDataException("Unidentified input.");
        var next = new Selection(path, identity);
        Arm();
        try { await vault.SaveAsync(account, JsonSerializer.Serialize(next), token); }
        catch { RequestRemoval(); throw; }
        if (!RemovalPending) selection = next;
    }

    private static bool IsActivityPath(string? path) => !string.IsNullOrEmpty(path) &&
        Path.IsPathFullyQualified(path) && path.EndsWith(".activity", StringComparison.OrdinalIgnoreCase);

    private static FileStream Open(string path) => new(path, FileMode.Open, FileAccess.Read,
        FileShare.ReadWrite | FileShare.Delete, 4096, FileOptions.Asynchronous);

    public ValueTask<string?> IdentifyAsync(string slot, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        return ValueTask.FromResult(slot == Slot ? selection?.Identity : null);
    }

    // The synthetic append-only format uses one UTC timestamp and LF per record.
    // Fixed-width records permit a bounded read directly from the committed record offset.
    public async ValueTask<IReadOnlyList<InputRecord>> ReadAsync(string slot, string identity, long offset,
        CancellationToken token)
    {
        var current = selection;
        if (slot != Slot || current == null || current.Identity != identity) return [];
        using var file = Open(current.Path);
        if (identify(file.SafeFileHandle) != identity)
            throw new InvalidDataException("Select the replacement input.");
        const int size = 21;
        file.Position = checked(offset * size);
        long available = file.Length - file.Position;
        if (available < 0) throw new InvalidDataException("Input must be append-only.");
        int count = (int)Math.Min(128, available / size);
        var buffer = new byte[count * size];
        await file.ReadExactlyAsync(buffer, token);
        var records = new List<InputRecord>(count);
        for (int i = 0; i < count; i++)
        {
            string timestamp = Encoding.ASCII.GetString(buffer, i * size, size - 1);
            if (buffer[(i + 1) * size - 1] != 10 || !DateTimeOffset.TryParseExact(timestamp,
                "yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var captured))
                throw new InvalidDataException("Invalid activity record.");
            records.Add(new(InputKind.WorkActivity, captured));
        }
        return records;
    }
}

internal sealed class LegacySelectionException : Exception { }
