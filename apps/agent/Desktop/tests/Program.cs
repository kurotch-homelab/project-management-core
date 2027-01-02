using Avalonia;
using Avalonia.Controls;
using Avalonia.Headless;
using Avalonia.Input;
using Avalonia.Themes.Fluent;
using Avalonia.VisualTree;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Desktop;
using DesktopProgram = ProjectManagement.Agent.Desktop.Program;

namespace DesktopChecks;

public sealed class TestApp : Application
{
    public override void Initialize() => Styles.Add(new FluentTheme());
    public static AppBuilder BuildAvaloniaApp() => AppBuilder.Configure<TestApp>()
        .UseSkia().UseHeadless(new AvaloniaHeadlessPlatformOptions { UseHeadlessDrawing = false });
}

internal static partial class Program
{
    private static void Check(bool ok, string expected)
    {
        if (!ok) throw new InvalidOperationException(expected);
    }

    public static async Task Main(string[] args)
    {
        if (args is [ProjectManagement.Agent.Sync.OwnedProcess.HostArgument]) { Environment.ExitCode = await ProjectManagement.Agent.Sync.OwnedProcess.Serve(ReportCli.ProbeCommand); return; }
        if (args is ["--native-login-item"] && OperatingSystem.IsMacOSVersionAtLeast(13)) { await NativeLoginItem(); return; }
        if (args is ["--lifecycle"]) { await LifecycleChecks(); return; }
        if (args is ["--lifetime-parent", var operation, var directory]) { await ToolParent(operation, directory); return; }
        if (args is ["--report-host", var providerName, var requestedModel]) { Environment.ExitCode = await ReportCommand.Host(providerName, requestedModel); return; }
        if (args is ["--test-resident", var testRoot, var testPipe]) { await TestResident(testRoot, testPipe); return; }
        if (args is ["--installer-hook", var hook, var root, var scope] && OperatingSystem.IsWindows())
        {
            var entries = new ProjectManagement.Agent.Platform.LoginStartup.RunEntries(scope);
            DesktopProgram.ConfigureInstaller(() => UserDataRemoval.Uninstall(root, scope, path => {
                ProjectManagement.Agent.Platform.LoginStartup.RemoveEntries(entries);
                ProjectManagement.Agent.Platform.CredentialStore.Create(scope).DeleteAll();
                AgentStorage.RemoveProfiles(path);
            }))
                .SetLocator(new Velopack.Locators.TestVelopackLocator("Example", "1.0.0", root, null))
                .SetArgs([hook, "1.0.0"]).Run();
            return;
        }
        if (args is ["--setup-image", var output, var state, var theme]) { await SetupChecks(output, state, theme == "dark"); return; }
        if (args is ["--wait-descendant", var channel])
        {
            using var pipe = new System.IO.Pipes.NamedPipeClientStream(".", channel, System.IO.Pipes.PipeDirection.Out);
            await pipe.ConnectAsync(5000); await pipe.WriteAsync(BitConverter.GetBytes(Environment.ProcessId));
            await Task.Delay(Timeout.Infinite); return;
        }
        if (args is ["--writer-parent", var pipeName])
        {
            var parentExe = Environment.ProcessPath!; List<string> command = Path.GetFileNameWithoutExtension(parentExe) == "dotnet" ? [typeof(Program).Assembly.Location] : [];
            command.AddRange(["--writer-tree", pipeName]);
            await new ProjectManagement.Agent.Sync.StdinReportWriter("example", parentExe, command, () => Directory.CreateTempSubdirectory("writer-")).Write("example", 100, default); return;
        }
        if (args is ["--writer-tree", var channelName])
        {
            if (!ProjectManagement.Agent.Sync.ReportProcessGroup.StartHost()) throw new IOException();
            var start = new System.Diagnostics.ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = false, CreateNoWindow = true };
            if (Path.GetFileNameWithoutExtension(start.FileName) == "dotnet") start.ArgumentList.Add(typeof(Program).Assembly.Location);
            start.ArgumentList.Add("--wait-descendant"); start.ArgumentList.Add(channelName);
            using var child = System.Diagnostics.Process.Start(start)!; await child.WaitForExitAsync(); return;
        }
        if (args is ["--writer-fixture"])
        {
            if (!ProjectManagement.Agent.Sync.ReportProcessGroup.StartHost()) throw new IOException();
            Console.InputEncoding = new System.Text.UTF8Encoding(false);
            Console.OutputEncoding = new System.Text.UTF8Encoding(false);
            var text = await Console.In.ReadToEndAsync();
            if (text.Length != 300000 || !text.EndsWith('終') || !text.StartsWith("架空の作業") || Directory.GetFileSystemEntries(Environment.CurrentDirectory).Length != 0)
                throw new InvalidDataException();
            Console.Write("検証用の下書き token=sample-value /home/example/file"); return;
        }
        if (args is ["--check-providers"])
        {
            foreach (var provider in await ReportCli.Probe(default))
                Console.WriteLine($"{provider.Provider}: installed={provider.Installed}, signedIn={provider.SignedIn}, check={provider.Limitation}");
            return;
        }
        if (args is ["--redact-fixtures" or "--material-fixtures" or "--material-times"])
        {
            Console.InputEncoding = Console.OutputEncoding = new System.Text.UTF8Encoding(false);
            var inputs = System.Text.Json.JsonSerializer.Deserialize<string[]>(Console.In.ReadToEnd())!;
            if (args[0] == "--material-times")
            {
                Console.Write(System.Text.Json.JsonSerializer.Serialize(inputs.Select(input =>
                {
                    var timer = System.Diagnostics.Stopwatch.StartNew();
                    Check(ProjectManagement.Agent.Sync.ReportMaterials.Clean(input, "作業場所").Length > 0, "Retain prose or count omitted lines");
                    return timer.ElapsedMilliseconds;
                })));
            }
            else Console.Write(System.Text.Json.JsonSerializer.Serialize(inputs.Select(input => args[0] == "--material-fixtures"
                ? ProjectManagement.Agent.Sync.ReportRedactor.Material(input, "作業場所")
                : ProjectManagement.Agent.Sync.ReportRedactor.Inline(input, "作業場所"))));
            return;
        }
        if (args is ["--count-japanese-lines"]) { CountJapaneseLines(); return; }
        if (args is ["--count-codex-materials"]) { CountCodexMaterials(); return; }
        if (args is ["--read-only-trial"]) { ReadOnlyTrial(); return; }
        if (args is ["--published-v2", var exe]) { await PublishedCheck(exe); return; }
        if (args is ["--settings-image", var image])
        {
            using var sessionImage = HeadlessUnitTestSession.StartNew(typeof(TestApp));
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            await sessionImage.Dispatch(async () =>
            {
                var dir = Directory.CreateTempSubdirectory("agent-image-");
                try
                {
                    File.WriteAllText(Path.Combine(dir.FullName, "origin"), "https://example.test");
                    var window = new DeviceWindow(dir.FullName, new FakePlatform()) { Width = 510, Height = 900 };
                    window.Show();
                    using var frame = window.CaptureRenderedFrame() ?? throw new InvalidOperationException();
                    frame.Save(image);
                    await window.Finish();
                }
                finally { dir.Delete(true); }
                return true;
            }, limit.Token);
            return;
        }
        if (args is ["--hub"] or ["--hub", "--drop-after-two"])
        {
            await using var manual = new LocalHub(DesktopProgram.DemoHub.Port) { DropAfterTwo = args.Length == 2 };
            await manual.RunAsync();
            return;
        }
        if (args is ["--native-file-identity", var rid]) CheckNativeFileIdentity(rid);
        else if (args.Length != 0) throw new ArgumentException("Unknown DesktopChecks arguments.");
        await LifecycleChecks();
        await ActivityChecks();
        await ProtocolExamples();
        OutputChecks();
        await WorkspaceChecks();
        await MaterialChecks(); await ReviewInputs(); await ReviewReceipts(); MaterialTextAndNames(); await MaterialVersions();
        for (int seed = 0; seed < 96; seed++) await FirstSetupReceipts(seed); await LeaseRecovery(); ReviewPolicies();
        var runtime = Environment.ProcessPath!;
        string[] fixtureArgs = Path.GetFileNameWithoutExtension(runtime) == "dotnet" ?
            [typeof(Program).Assembly.Location, "--writer-fixture"] : ["--writer-fixture"];
        var writer = new ProjectManagement.Agent.Sync.StdinReportWriter("fixture", runtime, fixtureArgs);
        await GenerationChecks(writer);
        await StopWriterTree(runtime, fixtureArgs[..^1]); await StopOrphan(runtime, fixtureArgs[..^1]);

        using var session = HeadlessUnitTestSession.StartNew(typeof(TestApp));
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        await session.Dispatch(async () =>
        {
            await using var hub = new LocalHub(0);
            await hub.StartAsync();
            using var f = new Fixture(hub.Address);
            using (DesktopProgram.AcquireLease(f.Queue))
            {
                try
                {
                    using var duplicate = DesktopProgram.AcquireLease(f.Queue);
                    throw new InvalidOperationException("Second resident must be refused.");
                }
                catch (IOException) { }
            }
            await using (var normal = await f.OpenAsync(demo: false))
            {
                await normal.CommandAsync(AgentCommand.RegisterDevice);
                Check(normal.Snapshot.Phase == SyncPhase.Unregistered && normal.Message.Contains("登録方式") &&
                    hub.Bodies.Count == 0, "Normal profile requires a registration provider.");
            }
            await ReviewChecksAsync();
            var settingsRoot = Directory.CreateTempSubdirectory("agent-settings-");
            try
            {
                var settings = new DeviceWindow(settingsRoot.FullName, new FakePlatform()) { Width = 340 };
                settings.Show();
                var fields = settings.GetVisualDescendants().OfType<TextBox>().ToArray();
                fields[0].Focus(); Press(settings, PhysicalKey.Tab);
                Check(fields[1].IsFocused && fields.All(f => f.Bounds.Width <= 340), "Narrow registration form and keyboard order");
                Press(settings, PhysicalKey.Escape); Check(!settings.IsVisible, "Escape hides the v2 settings");
                await settings.Finish();
            }
            finally { settingsRoot.Delete(true); }
            await RegistrationsAndRetry(f, hub);
            await KeyboardAndExit(f, hub);
            await ReviewSetup();
            await RegistrationWalk();
            await ReinstallWalk();
            await RefusalGuidance();
            return true;
        }, timeout.Token);
        Console.WriteLine("Desktop checks passed (headless UI, mock OS and loopback HTTP).");
    }

    private static async Task RegistrationsAndRetry(Fixture f, LocalHub hub)
    {
        await using (var first = await f.OpenAsync())
        {
            f.Platform.FailSave = true;
            await first.CommandAsync(AgentCommand.RegisterDevice);
            await first.TickAsync();
            Check(first.Snapshot.Phase == SyncPhase.Unregistered && first.Message.Length > 0 && hub.Bodies.Count == 0,
                "Failed credential save must hold all transmission.");
            f.Platform.FailSave = false;
            await first.CommandAsync(AgentCommand.RegisterDevice);
            Check(first.Snapshot.Phase == SyncPhase.Stopped, "Registration finishes stopped.");
            await first.CommandAsync(AgentCommand.Start);
            await first.TickAsync();
            Check(f.Handles == 0 && hub.Bodies.Count == 0, "No consent means no file probe or delivery.");
            await first.SelectAsync(f.FileName);
            hub.DropAfterTwo = true;
            await first.TickAsync();
            Check(first.Snapshot.Phase == SyncPhase.WaitingToRetry && first.Snapshot.PendingCount == 3 &&
                hub.Events.Count == 2, "Hold three events after a lost response.");
            await CheckReceipts(hub, 2, 2, 0);
        }
        await using (var again = await f.OpenAsync())
        {
            Check(again.Selected && again.Snapshot.Phase == SyncPhase.WaitingToRetry, "Restore consent and durable retry state.");
            await again.CommandAsync(AgentCommand.Stop);
            int handles = f.Handles;
            f.Generation = "mock-generation-two";
            File.WriteAllText(f.FileName + ".new", "2025-12-02T01:00:00Z\n");
            File.Move(f.FileName + ".new", f.FileName, overwrite: true);
            await again.TickAsync();
            await again.CommandAsync(AgentCommand.Retry);
            Check(again.Snapshot.Phase == SyncPhase.Stopped && again.Snapshot.PendingCount == 3 &&
                f.Handles == handles && hub.Bodies.Count == 1, "Stop fences retry and replacement reads.");
            await again.CommandAsync(AgentCommand.Start);
            await again.TickAsync();
            Check(again.Message.Contains("選び直") && hub.Bodies.Count == 2 && hub.Bodies[0] == hub.Bodies[1] &&
                hub.Events.Count == 3 && again.Snapshot.PendingCount == 0, "Resend exact backlog and require approval of replacement.");
            await CheckReceipts(hub, 3, 3, 2);
            await again.SelectAsync(f.FileName);
            hub.Offline = true;
            await again.TickAsync();
            Check(again.Snapshot.Phase == SyncPhase.WaitingToRetry && again.Snapshot.PendingCount == 1,
                "Transient rejection enables retry without advancing the receipt.");
            hub.Offline = false;
            await again.CommandAsync(AgentCommand.Retry);
            Check(hub.Events.Count == 4 && hub.Events[4].GetProperty("capturedAt").GetString() == "2025-12-02T01:00:00Z",
                "A newly approved generation starts at offset zero.");
            f.Denied = true;
            var before = again.Snapshot;
            await again.TickAsync();
            Check(again.Snapshot == before && again.Message.Length > 0 && !again.Message.Contains(f.FileName),
                "Permission loss retains the cursor and reports a safe error.");
            f.Denied = false;
            await again.SelectAsync(null);
            handles = f.Handles;
            await again.TickAsync();
            Check(!again.Selected && f.Handles == handles, "Revocation prevents subsequent opens.");
            await again.SetLoginAsync(true);
            await again.CommandAsync(AgentCommand.OpenWeb);
            Check(f.Platform.Login && f.Platform.WebOpens == 1, "Use injected startup and browser services.");
        }
        var queue = File.ReadAllText(Directory.GetFiles(f.Queue, "queue.json", SearchOption.AllDirectories).Single());
        foreach (var marker in new[] { f.FileName, Path.GetFileName(f.FileName), f.Generation, DesktopProgram.DemoCredential })
            Check(!queue.Contains(marker) && hub.Bodies.All(b => !b.Contains(marker)), "Local details in queue or batch.");
    }

    private static async Task KeyboardAndExit(Fixture f, LocalHub hub)
    {
        var host = await f.OpenAsync();
        Check(!host.Selected && host.NextLogin == ProjectManagement.Agent.Platform.LoginMode.Demo, "Restore revoked input and login preference.");
        SettingsWindow? window = null;
        bool ended = false;
        async Task Exit()
        {
            await host.DisposeAsync();
            window!.Finish();
            ended = true;
        }
        window = new SettingsWindow(host, true, Exit) { Width = 280, Height = 300 };
        window.Show();
        window.Activate();
        var buttons = window.GetVisualDescendants().OfType<Button>().ToArray();
        Button Button(string label) => buttons.Single(b => Equals(b.Content, label));
        var scroll = (ScrollViewer)window.Content!;
        Check(scroll.Extent.Height > scroll.Viewport.Height && scroll.Extent.Width <= scroll.Viewport.Width + 1,
            "At narrow width settings scroll vertically.");
        var native = new ResidentMenu(host, window.Show, Exit);
        void RefreshMenu() => native.Refresh(host.Snapshot);
        host.Changed += RefreshMenu;
        void MenuMatches()
        {
            var actual = native.Items.OfType<NativeMenuItem>().Take(6).Select(i => (i.Header, i.IsEnabled));
            Check(actual.SequenceEqual(AgentMenu.Actions(host.Snapshot).Select(a => ((string?)a.Label, a.Enabled))),
                "Resident menu uses shared labels and command availability.");
        }
        MenuMatches();
        var stop = Button("同期を停止");
        stop.Focus();
        Press(window, PhysicalKey.Space);
        await Until(() => host.Snapshot.Phase == SyncPhase.Stopped);
        MenuMatches();
        Check(!Button("未送信を再送").IsEnabled && Button("同期を開始").IsEnabled, "Stopped UI matches contract.");
        Press(window, PhysicalKey.Tab);
        Check(window.FocusManager?.GetFocusedElement() is Button { IsEnabled: true }, "Tab reaches enabled action.");
        Press(window, PhysicalKey.Escape);
        Check(!window.IsVisible && !ended, "Escape hides settings and keeps resident alive.");
        await host.CommandAsync(AgentCommand.Start);
        await host.SelectAsync(f.FileName);
        File.AppendAllText(f.FileName, "2025-12-02T02:00:00Z\n");
        await host.TickAsync();
        Check(hub.Events.Count == 5, "Sync continues with settings hidden.");
        // Drive the same click callback that the native menu exporter dispatches.
        void TrayClick(AgentCommand command)
        {
            var label = AgentMenu.Actions(host.Snapshot).Single(a => a.Command == command).Label;
            var item = native.Items.OfType<NativeMenuItem>().Single(i => i.Header == label);
            Check(item.IsEnabled, "Native command should be enabled.");
            ((INativeMenuItemExporterEventsImplBridge)item).RaiseClicked();
        }
        TrayClick(AgentCommand.ShowStatus);
        Check(window.IsVisible, "Status in the resident menu reopens hidden settings.");
        TrayClick(AgentCommand.OpenWeb);
        Check(f.Platform.WebOpens == 2, "Native Web item invokes the OS boundary.");
        window.Activate();
        hub.Hold = new(TaskCreationOptions.RunContinuationsAsynchronously);
        File.AppendAllText(f.FileName, "2025-12-02T03:00:00Z\n");
        var inFlight = host.TickAsync();
        await hub.Hold.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Button("終了").Focus();
        Press(window, PhysicalKey.Space);
        await Until(() => ended);
        await inFlight;
        var requests = hub.Bodies.Count;
        await host.TickAsync();
        Check(!window.IsVisible && hub.Bodies.Count == requests, "Exit drains outstanding work and prevents more sends.");
        host.Changed -= RefreshMenu;
        await using var reopened = await f.OpenAsync();
        Check(reopened.Snapshot.PendingCount == 1, "Interrupted unacknowledged send remains durable.");
    }

    private static void Press(Window window, PhysicalKey key)
    {
        window.KeyPressQwerty(key, RawInputModifiers.None);
        window.KeyReleaseQwerty(key, RawInputModifiers.None);
    }

    private static async Task Until(Func<bool> condition)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (!condition()) await Task.Delay(10, timeout.Token);
    }
}
