using System.Reflection;
using System.Text.Json;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Input;
using Avalonia.Platform.Storage;
using Avalonia.VisualTree;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Desktop;
using ProjectManagement.Agent.Platform;
using DesktopProgram = ProjectManagement.Agent.Desktop.Program;

namespace DesktopChecks;

// Only the URI and disposal of a picker result are used by the settings window.
public class NonLocalFile : DispatchProxy
{
    protected override object? Invoke(MethodInfo? method, object?[]? args) =>
        method?.Name == "get_Path" ? new Uri("content://sample/input") : null;
}

internal static partial class Program
{
    private static async Task ReviewChecksAsync()
    {
        await using var hub = new LocalHub(0);
        await hub.StartAsync();
        await RevocationAsync(hub);
        await RemovalChecksAsync();
        await PickerAndRecoveryAsync();
        await IndependentSettingsAsync(hub.Address);
        await WindowsIdentityAsync(hub.Address);
        await StartupChecks.RunAsync();
    }

    private static async Task CheckReceipts(LocalHub hub, int unique, int through, int duplicates)
    {
        using var http = DesktopProgram.LocalClient(hub.Address);
        using var response = await http.GetAsync("/");
        response.EnsureSuccessStatusCode();
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        var receipt = json.RootElement;
        Check(response.Headers.CacheControl?.NoStore == true && receipt.GetPropertyCount() == 3 &&
            receipt.GetProperty("uniqueEvents").GetInt64() == unique &&
            receipt.GetProperty("receivedThrough").GetInt64() == through &&
            receipt.GetProperty("duplicates").GetInt64() == duplicates, "Expose only fresh aggregate receipt counters.");
    }

    private static async Task RevocationAsync(LocalHub hub)
    {
        using var f = new Fixture(hub.Address);
        int handles;
        await using (var host = await f.OpenAsync())
        {
            await host.CommandAsync(AgentCommand.RegisterDevice);
            await host.CommandAsync(AgentCommand.Start);
            await host.SelectAsync(f.FileName);
            hub.Offline = true;
            await host.TickAsync();
            Check(host.Snapshot.PendingCount == 3, "Seed a durable backlog.");
            File.AppendAllText(f.FileName, "2025-12-02T01:00:00Z\n");
            f.Platform.FailDelete = true;
            f.Platform.DeleteGate = new(TaskCreationOptions.RunContinuationsAsynchronously);
            Task? removal = null;
            // Revoke while CollectAsync holds its gate and the input handle is open.
            f.OnIdentify = () => { f.OnIdentify = null; removal = host.SelectAsync(null); };
            await host.TickAsync();
            Check(removal is { IsCompleted: false } && !host.Selected && host.Removing && host.RemovalPending &&
                host.Snapshot.PendingCount == 3, "Cancel the in-flight read before waiting for vault deletion.");
            var window = new SettingsWindow(host, true, () => Task.CompletedTask);
            window.Show(); window.Activate();
            Check(VisibleText(window, "許可を削除中") && !Button(window, "入力ファイルを選ぶ").IsEnabled,
                "Show pending removal while storage is busy.");
            int reads = f.Platform.SelectionReads;
            var interrupted = new ApprovedInput(f.Platform, DesktopProgram.DemoDevice + "-selection", new InputSessionMarker(f.Queue), _ => "unused");
            await interrupted.RestoreAsync(default);
            Check(!interrupted.HasSelection && interrupted.RemovalPending && f.Platform.SelectionReads == reads,
                "An interrupted deletion fences a fresh reader before vault access.");
            handles = f.Handles;
            File.AppendAllText(f.FileName, "2025-12-02T02:00:00Z\n");
            await host.TickAsync();
            f.Platform.DeleteGate.SetResult();
            await removal!;
            Check(!host.Removing && host.RemovalPending && VisibleText(window, "許可解除が未完了") &&
                Button(window, "許可の削除を再試行").IsEnabled, "Report failed deletion and offer retry.");
            await host.SelectAsync(f.FileName);
            await host.TickAsync();
            Check(!host.Selected && handles == f.Handles && host.Snapshot.PendingCount == 3,
                "Failed deletion blocks fresh approval and appended input without losing the backlog.");
            window.Finish();
        }
        await using (var again = await f.OpenAsync())
        {
            Check(again.RemovalPending && !again.Selected && again.Snapshot.PendingCount == 3, "Remember incomplete revocation.");
            f.Platform.FailDelete = false;
            var window = new SettingsWindow(again, true, () => Task.CompletedTask);
            window.Show(); window.Activate();
            Button(window, "許可の削除を再試行").Focus();
            Press(window, PhysicalKey.Space);
            await Until(() => !again.RemovalPending);
            await again.TickAsync();
            hub.Offline = false;
            await again.CommandAsync(AgentCommand.Retry);
            Check(again.Snapshot.PendingCount == 0 && f.Handles == handles && !again.Selected,
                "Retry removes only consent; the previous three events can still be delivered.");
            await CheckReceipts(hub, 3, 3, 0);
            window.Finish();
        }
        await using var clean = await f.OpenAsync();
        await clean.TickAsync();
        Check(!clean.Selected && !clean.RemovalPending && f.Handles == handles, "Removal remains complete after restart.");
    }

    private static Button Button(Window window, string label) =>
        window.GetVisualDescendants().OfType<Button>().Single(b => Equals(b.Content, label));

    private static bool VisibleText(Window window, string text) => window.GetVisualDescendants().OfType<TextBlock>()
        .Any(b => b.IsVisible && b.Text?.Contains(text, StringComparison.Ordinal) == true);

    private static async Task PickerAndRecoveryAsync()
    {
        // Use a separate device queue and hub so receipt positions start at one.
        await using var hub = new LocalHub(0);
        await hub.StartAsync();
        using var f = new Fixture(hub.Address);
        await using var host = await f.OpenAsync();
        await host.CommandAsync(AgentCommand.RegisterDevice);
        await host.CommandAsync(AgentCommand.Start);
        await host.SelectAsync(f.FileName);
        await host.TickAsync();
        foreach (var nonLocal in new[] { false, true })
        {
            var window = new SettingsWindow(host, true, () => Task.CompletedTask, _ =>
                nonLocal ? Task.FromResult<IReadOnlyList<IStorageFile>>([DispatchProxy.Create<IStorageFile, NonLocalFile>()])
                         : throw new IOException()) { Width = 280, Height = 300 };
            window.Show(); window.Activate();
            var warning = nonLocal ? "この端末上のファイル" : "入力ファイルを選択できません";
            Check(!VisibleText(window, warning), "Picker starts without a warning.");
            Button(window, "入力ファイルを選ぶ").Focus();
            Press(window, PhysicalKey.Space);
            Check(VisibleText(window, warning) && window.FocusManager?.GetFocusedElement() is TextBlock,
                "Move focus to the visible picker warning at narrow width.");
            var feedback = (TextBlock)window.FocusManager!.GetFocusedElement()!;
            var scroll = (ScrollViewer)window.Content!;
            await Until(() => feedback.Bounds.Height > 0 && feedback.TranslatePoint(default, scroll) is { } point &&
                point.Y >= 0 && point.Y + feedback.Bounds.Height <= scroll.Bounds.Height + 1);
            await host.TickAsync();
            Check(VisibleText(window, warning), "Timer refresh retains the picker warning.");
            if (nonLocal)
            {
                File.AppendAllText(f.FileName, "2025-12-02T01:00:00Z\n");
                f.Denied = true;
                await host.TickAsync();
                Check(VisibleText(window, "アクセス権") && VisibleText(window, warning), "Show both independent input errors.");
                f.Denied = false;
                await host.TickAsync();
                await CheckReceipts(hub, 4, 4, 0);
                Check(!VisibleText(window, "アクセス権") && VisibleText(window, warning),
                    "Recovery sends only the unread row and clears only the read warning.");
            }
            window.Finish();
        }
    }

    private static async Task IndependentSettingsAsync(Uri address)
    {
        using var f = new Fixture(address);
        await using (var first = await f.OpenAsync()) await first.SelectAsync(f.FileName);
        f.Platform.Login = true;
        f.Platform.FailSelectionRead = true;
        await using (var host = await f.OpenAsync())
        {
            Check(host.NextLogin == LoginMode.Demo && !host.Selected && host.Message.Contains("復元"), "Independent startup reads.");
            var window = new SettingsWindow(host, true, () => Task.CompletedTask);
            window.Show(); window.Activate();
            f.Platform.FailLoginChange = true;
            Button(window, "ログイン時起動を無効にする").Focus();
            Press(window, PhysicalKey.Space);
            Check(host.NextLogin == LoginMode.Demo && VisibleText(window, "変更できません") && VisibleText(window, "復元"),
                "Failed startup write preserves observed setting and both warnings.");
            f.Platform.FailLoginChange = false;
            Button(window, "ログイン時起動を無効にする").Focus();
            Press(window, PhysicalKey.Space);
            Check(host.NextLogin == LoginMode.Off && host.Message.Contains("復元"), "Disable startup even if input restore failed.");
            window.Finish();
        }
        f.Platform.FailSelectionRead = false;
        f.Platform.FailLoginRead = true;
        await using var again = await f.OpenAsync();
        Check(again.Selected && again.NextLogin == null && again.Message.Contains("再確認"), "Keep restored input when startup read fails.");
        await again.SelectAsync(null);
        Check(!again.Selected && again.Message.Contains("再確認"), "Revocation works while login state is unknown.");
        var retry = new SettingsWindow(again, true, () => Task.CompletedTask);
        retry.Show(); retry.Activate();
        f.Platform.FailLoginRead = false;
        Button(retry, "ログイン時起動を再確認").Focus();
        Press(retry, PhysicalKey.Space);
        Check(again.NextLogin == LoginMode.Off && again.Message.Length == 0 && VisibleText(retry, "起動しません"),
            "Refresh the unknown login state from the keyboard.");
        retry.Finish();
    }

    private static async Task WindowsIdentityAsync(Uri address)
    {
        string Id(ulong volume, ulong low, ulong high, long created) => FileIdentity.WindowsGeneration(volume, low, high, created);
        var first = Id(1, 2, 3, 4);
        Check(new[] { first, Id(1, 2, 9, 4), Id(1, 9, 3, 4), Id(9, 2, 3, 4), Id(1, 2, 3, 9) }.Distinct().Count() == 5,
            "Include volume, all 128 file-ID bits and file creation time.");
        foreach (var invalid in new (ulong volume, ulong low, ulong high, long created)[] {
            (0, 1, 2, 3), (1, 0, 0, 3), (1, ulong.MaxValue, ulong.MaxValue, 3), (1, 2, 3, 0) })
        {
            try { Id(invalid.volume, invalid.low, invalid.high, invalid.created); throw new InvalidOperationException("Unidentified file accepted."); }
            catch (IOException) { }
        }
        using var f = new Fixture(address);
        string key = DesktopProgram.DemoDevice + "-selection";
        await f.Platform.SaveAsync(key, JsonSerializer.Serialize(new { Path = f.FileName, Identity = "win-00000001-0000000000000002-0000000000000004" }), default);
        await using var host = await f.OpenAsync();
        await host.CommandAsync(AgentCommand.RegisterDevice);
        await host.CommandAsync(AgentCommand.Start);
        await host.TickAsync();
        Check(!host.Selected && host.Message.Contains("旧Windows") && f.Handles == 0, "Legacy identity never authorizes a file open.");
        f.Generation = "";
        await host.SelectAsync(f.FileName);
        Check(!host.Selected, "Unknown generation cannot grant consent.");
        f.Generation = first;
        await host.SelectAsync(f.FileName);
        f.Generation = Id(1, 2, 9, 4);
        await host.TickAsync();
        Check(host.Snapshot.PendingCount == 0 && host.Message.Contains("選び直"), "High-bit-only replacement cannot be collected.");
    }
}
