using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.ApplicationLifetimes;
using Avalonia.Platform;
using Avalonia.Themes.Fluent;
using Avalonia.Threading;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Platform;

namespace ProjectManagement.Agent.Desktop;

public sealed class AgentApp : Application
{
    private IClassicDesktopStyleApplicationLifetime desktop = null!;
    private FileStream? lease;
    private HttpClient? client;
    private Resident? host;
    private SettingsWindow? settings;
    private DeviceWindow? device;
    private readonly CancellationTokenSource activation = new();
    private TrayIcon? tray;
    private DispatcherTimer? timer;
    private ResidentMenu? menu;
    private Task initialization = Task.CompletedTask;
    private bool quitting;

    public override void Initialize()
    {
        Name = "案件管理";
        Styles.Add(new FluentTheme());
    }

    public override void OnFrameworkInitializationCompleted()
    {
        desktop = (IClassicDesktopStyleApplicationLifetime)ApplicationLifetime!;
        desktop.Startup += (_, _) => initialization = StartAsync();
        desktop.ShutdownRequested += (_, e) =>
        {
            if (quitting) return;
            e.Cancel = true;
            Dispatcher.UIThread.Post(async () => await QuitAsync());
        };
        base.OnFrameworkInitializationCompleted();
    }

    private async Task StartAsync()
    {
        bool loginLaunch = LoginStartup.IsLoginLaunch;
        var demo = desktop.Args?.Contains("--demo") == true || loginLaunch && File.Exists(Path.Combine(AgentStorage.Root, AgentStorage.LoginModeFile));
        try
        {
            var root = AgentStorage.Root;
            try { lease = Program.AcquireLease(root); }
            catch (IOException)
            {
                using var pipe = new System.IO.Pipes.NamedPipeClientStream(".", UserDataRemoval.ActivationPipe, System.IO.Pipes.PipeDirection.Out,
                    System.IO.Pipes.PipeOptions.Asynchronous | System.IO.Pipes.PipeOptions.CurrentUserOnly);
                await pipe.ConnectAsync(2000);
                await pipe.WriteAsync(new byte[] { UserDataRemoval.Show }); quitting = true; desktop.Shutdown(); return;
            }
            _ = ListenAsync();
            var folder = AgentStorage.Profile(root, demo);
            if (!demo)
            {
                device = new DeviceWindow(folder, removeLocal: () => QuitAsync(true));
                await device.CheckStoredRegistration();
                if (quitting) return;
                var native = new NativeMenu();
                native.Add(new NativeMenuItem { Header = "案件管理", IsEnabled = false });
                var state = new NativeMenuItem { Header = device.Status, IsEnabled = false };
                native.Add(state);
                void Item(string label, Func<Task> action)
                {
                    var item = new NativeMenuItem { Header = label };
                    item.Click += async (_, _) => await action(); native.Add(item);
                }
                Item("設定を開く", () => { ShowSettings(); return Task.CompletedTask; });
                Item("Web を開く", device.OpenWeb); Item("終了", QuitAsync);
                using var image = AssetLoader.Open(new Uri("avares://Agent.Desktop/Assets/tray.png"));
                tray = new TrayIcon { Icon = new WindowIcon(image), Menu = native, ToolTipText = "案件管理", IsVisible = true };
                tray.Clicked += (_, _) => ShowSettings(); TrayIcon.SetIcons(this, [tray]);
                device.Changed += () => { state.Header = device.Status; tray.ToolTipText = "案件管理　" + device.Status; };
                if (!loginLaunch && desktop.Args?.Contains("--background") != true) ShowSettings();
                await device.Tick(); return;
            }
            client = Program.LocalClient(demo ? Program.DemoHub : Program.LocalWeb);
            host = await Program.OpenAsync(folder, demo, client);
            if (quitting) return;
            settings = new SettingsWindow(host, demo, QuitAsync, removeLocal: () => QuitAsync(true));
            menu = new ResidentMenu(host, ShowSettings, QuitAsync);
            using var asset = AssetLoader.Open(new Uri("avares://Agent.Desktop/Assets/tray.png"));
            tray = new TrayIcon { Icon = new WindowIcon(asset), Menu = menu, IsVisible = true };
            tray.Clicked += (_, _) => ShowSettings();
            TrayIcon.SetIcons(this, [tray]);
            host.Changed += Refresh;
            Refresh();
            timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(5) };
            timer.Tick += async (_, _) => await host.TickAsync();
            timer.Start();
            if (!loginLaunch && desktop.Args?.Contains("--background") != true) ShowSettings();
        }
        catch (Exception)
        {
            if (quitting) return;
            var failed = new Window
            {
                Title = "案件管理",
                SizeToContent = SizeToContent.WidthAndHeight,
                Content = new TextBlock { Margin = new Thickness(16), Text = "起動できません。起動中のアプリと保管先を確認してください。" }
            };
            failed.Closed += async (_, _) => await QuitAsync();
            failed.Show();
        }
    }

    private void ShowSettings()
    {
        if (quitting) return;
        if (device != null) { device.Show(); device.Activate(); return; }
        if (settings == null) return;
        settings.Show();
        settings.Activate();
    }

    private async Task ListenAsync()
    {
        try
        {
            while (!activation.IsCancellationRequested)
            {
                using var pipe = new System.IO.Pipes.NamedPipeServerStream(UserDataRemoval.ActivationPipe, System.IO.Pipes.PipeDirection.In, 1,
                    System.IO.Pipes.PipeTransmissionMode.Byte, System.IO.Pipes.PipeOptions.Asynchronous | System.IO.Pipes.PipeOptions.CurrentUserOnly);
                await pipe.WaitForConnectionAsync(activation.Token);
                var message = new byte[1];
                if (await pipe.ReadAsync(message, activation.Token) == 0) continue;
                if (message[0] == UserDataRemoval.Quit) { await QuitAsync(); return; }
                if (message[0] == UserDataRemoval.Show) ShowSettings();
            }
        }
        catch (OperationCanceledException) { }
        catch (IOException) { }
    }

    private void Refresh()
    {
        tray!.ToolTipText = "案件管理　" + AgentMenu.StatusText(host!.Snapshot);
        menu!.Refresh(host.Snapshot);
    }

    private Task QuitAsync() => QuitAsync(false);

    private async Task QuitAsync(bool erase)
    {
        if (quitting) return;
        quitting = true;
        if (!erase) await activation.CancelAsync();
        if (device != null) await device.Finish();
        await initialization;
        timer?.Stop();
        if (host != null)
        {
            host.Changed -= Refresh;
            await host.DisposeAsync();
        }
        settings?.Finish();
        if (tray != null) { tray.IsVisible = false; TrayIcon.SetIcons(this, null); }
        client?.Dispose();
        if (erase)
        {
            try { await Task.Run(() => UserDataRemoval.Remove(AgentStorage.Root)); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
            {
                // Keep the lease until the user retries or exits.
                var retry = new Button { Content = "もう一度消す" };
                var notice = new Window { Title = "案件管理", SizeToContent = SizeToContent.WidthAndHeight,
                    Content = new StackPanel { Margin = new Thickness(20), Children = {
                        new TextBlock { Text = "削除できませんでした。OS のアクセス許可を確認してください。" }, retry } } };
                quitting = false;
                device = null; host = null; tray = null;
                retry.Click += async (_, _) => { retry.IsEnabled = false; await QuitAsync(true); notice.Close(); };
                notice.Closed += async (_, _) => { if (retry.IsEnabled) await QuitAsync(); };
                notice.Show(); return;
            }
            await activation.CancelAsync();
        }
        lease?.Dispose();
        if (erase) UserDataRemoval.RemoveEmptyRoot(AgentStorage.Root);
        desktop.Shutdown();
    }
}
