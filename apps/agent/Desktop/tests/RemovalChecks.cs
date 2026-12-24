using Avalonia.Input;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Desktop;
using DesktopProgram = ProjectManagement.Agent.Desktop.Program;

namespace DesktopChecks;

internal static partial class Program
{
    private sealed class FaultMarker(string directory) : InputSessionMarker(directory)
    {
        internal bool FailCreate, FailDelete;
        internal override void Create()
        {
            if (FailCreate) throw new IOException();
            base.Create();
        }
        internal override void Delete()
        {
            if (FailDelete) throw new UnauthorizedAccessException();
            base.Delete();
        }
    }

    private static async Task RemovalChecksAsync()
    {
        await using var hub = new LocalHub(0);
        await hub.StartAsync();
        await RevokeSavedInputAsync(hub);
        await RetryBothFailuresAsync(hub.Address);
        await RetryMarkerCleanupAsync(hub.Address);
        await ExitDuringSelectionAndRemovalAsync(hub.Address);
    }

    private static async Task RevokeSavedInputAsync(LocalHub hub)
    {
        using var f = new Fixture(hub.Address);
        await using (var first = await f.OpenAsync())
        {
            await first.CommandAsync(AgentCommand.RegisterDevice);
            await first.CommandAsync(AgentCommand.Start);
            await first.SelectAsync(f.FileName);
            await first.TickAsync();
            await CheckReceipts(hub, 3, 3, 0);
            hub.Offline = true;
            File.AppendAllText(f.FileName, "2025-12-02T01:00:00Z\n");
            await first.TickAsync();
            Check(first.Selected && first.Snapshot.PendingCount == 1, "Close normally with a grant and one queued event.");
        }
        var marker = new FaultMarker(f.Queue) { FailCreate = true };
        const string account = DesktopProgram.DemoDevice + "-selection";
        Check(!marker.Exists && await f.Platform.ReadAsync(account, default) != null, "Start with an existing stored grant.");
        int handles = f.Handles;
        await using (var fault = await f.OpenAsync(marker: marker))
        {
            Check(!fault.Selected && fault.CanRemove, "Offer removal even when restore cannot arm the marker.");
            var window = new SettingsWindow(fault, true, () => Task.CompletedTask);
            window.Show(); window.Activate();
            Button(window, "入力元の許可を解除").Focus();
            Press(window, PhysicalKey.Space);
            await Until(() => f.Platform.SelectionDeletes == 1 && !fault.Removing);
            Check(!fault.RemovalPending && !fault.CanRemove && VisibleText(window, "入力元は未選択") &&
                await f.Platform.ReadAsync(account, default) == null, "Delete the existing grant despite a failed marker create.");
            window.Finish();
        }
        await using var restored = await f.OpenAsync();
        File.AppendAllText(f.FileName, "2025-12-02T02:00:00Z\n");
        await restored.TickAsync();
        Check(!restored.Selected && !restored.RemovalPending && handles == f.Handles && restored.Snapshot.PendingCount == 1,
            "Repair and restart must not restore the old grant or collect the new row.");
        hub.Offline = false;
        await restored.CommandAsync(AgentCommand.Retry);
        await CheckReceipts(hub, 4, 4, 0);
        Check(restored.Snapshot.PendingCount == 0 && handles == f.Handles, "Deliver only the existing backlog using the device credential.");
        await restored.SelectAsync(f.FileName);
        await restored.TickAsync();
        await CheckReceipts(hub, 5, 5, 0);
        Check(restored.Snapshot.PendingCount == 0, "Explicit reselection collects only the unread row.");
    }

    private static async Task RetryBothFailuresAsync(Uri address)
    {
        using var f = new Fixture(address);
        await using (var first = await f.OpenAsync()) await first.SelectAsync(f.FileName);
        var marker = new FaultMarker(f.Queue) { FailCreate = true };
        f.Platform.FailDelete = true;
        await using (var fault = await f.OpenAsync(marker: marker))
        {
            await fault.SelectAsync(null);
            var window = new SettingsWindow(fault, true, () => Task.CompletedTask);
            window.Show(); window.Activate();
            Check(!fault.Selected && fault.RemovalPending && !marker.Exists && VisibleText(window, "以前の許可が復元") &&
                Button(window, "許可の削除を再試行").IsEnabled, "Both failures must warn that the stop is session-only.");
            await fault.SelectAsync(f.FileName);
            Check(!fault.Selected, "Pending removal holds selection in this session.");
            window.Finish();
        }
        // With neither durable write, a new process has only the prior grant.
        await using (var restored = await f.OpenAsync()) Check(restored.Selected, "Observe the limit reported by the warning.");
        await using (var retry = await f.OpenAsync(marker: marker))
        {
            await retry.SelectAsync(null);
            f.Platform.FailDelete = false;
            await retry.SelectAsync(null);
            Check(!retry.RemovalPending && !retry.Selected && retry.Message.Length == 0, "Retry through the recovered vault.");
        }
        await using var clean = await f.OpenAsync();
        Check(!clean.Selected && !clean.RemovalPending, "Completed retry survives restart.");
    }

    private static async Task RetryMarkerCleanupAsync(Uri address)
    {
        using var f = new Fixture(address);
        var marker = new FaultMarker(f.Queue);
        await using (var first = await f.OpenAsync(marker: marker))
        {
            await first.SelectAsync(f.FileName);
            marker.FailDelete = true;
            await first.SelectAsync(null);
            Check(marker.Exists && first.RemovalPending && f.Platform.SelectionDeletes == 1 &&
                await f.Platform.ReadAsync(DesktopProgram.DemoDevice + "-selection", default) == null,
                "If only cleanup fails, the grant is gone and the marker remains.");
        }
        int reads = f.Platform.SelectionReads;
        await using var retry = await f.OpenAsync();
        Check(retry.RemovalPending && !retry.Selected && reads == f.Platform.SelectionReads, "Fence restore after failed cleanup.");
        await retry.SelectAsync(null);
        Check(!marker.Exists && !retry.RemovalPending && f.Platform.SelectionDeletes == 2,
            "Deleting an already empty vault entry allows marker cleanup to finish.");
    }

    private static async Task ExitDuringSelectionAndRemovalAsync(Uri address)
    {
        using var f = new Fixture(address);
        var host = await f.OpenAsync();
        f.Platform.SelectionSaveGate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        f.Platform.DeleteGate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var selecting = host.SelectAsync(f.FileName);
        var removing = host.SelectAsync(null);
        var exiting = host.DisposeAsync().AsTask();
        Check(!selecting.IsCompleted && !removing.IsCompleted && !exiting.IsCompleted && !host.Selected && host.RemovalPending,
            "Revocation takes effect while a native save is in flight; exit waits.");
        f.Platform.SelectionSaveGate.SetResult();
        await selecting;
        await Until(() => f.Platform.SelectionDeletes == 1);
        Check(!host.Selected && !exiting.IsCompleted, "A late save cannot reactivate selection, and exit waits for deletion.");
        f.Platform.DeleteGate.SetResult();
        await Task.WhenAll(removing, exiting);
        await using var again = await f.OpenAsync();
        Check(!again.Selected && !again.RemovalPending, "Normal exit finishes the accepted removal after the late save.");
    }
}
