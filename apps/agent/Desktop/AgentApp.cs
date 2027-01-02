using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.ApplicationLifetimes;
using Avalonia.Platform;
using Avalonia.Themes.Fluent;
using Avalonia.Threading;
using ProjectManagement.Agent.Contracts;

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
    private const string ActivationPipe = "ProjectManagement.Agent.Activate";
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
        var demo = desktop.Args?.Contains("--demo") == true;
        try
        {
            var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "ProjectManagement.Agent");
            try { lease = Program.AcquireLease(root); }
            catch (IOException)
            {
                using var pipe = new System.IO.Pipes.NamedPipeClientStream(".", ActivationPipe, System.IO.Pipes.PipeDirection.Out,
                    System.IO.Pipes.PipeOptions.Asynchronous | System.IO.Pipes.PipeOptions.CurrentUserOnly);
                await pipe.ConnectAsync(2000);
                await pipe.WriteAsync(new byte[] { 1 }); quitting = true; desktop.Shutdown(); return;
            }
            _ = ListenAsync();
            var folder = Path.Combine(root, demo ? "demo" : "device");
            if (!demo)
            {
                device = new DeviceWindow(folder);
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
                if (desktop.Args?.Contains("--background") != true) ShowSettings();
                await device.Tick(); return;
            }
            client = Program.LocalClient(demo ? Program.DemoHub : Program.LocalWeb);
            host = await Program.OpenAsync(folder, demo, client);
            if (quitting) return;
            settings = new SettingsWindow(host, demo, QuitAsync);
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
            if (desktop.Args?.Contains("--background") != true) ShowSettings();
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
                using var pipe = new System.IO.Pipes.NamedPipeServerStream(ActivationPipe, System.IO.Pipes.PipeDirection.In, 1,
                    System.IO.Pipes.PipeTransmissionMode.Byte, System.IO.Pipes.PipeOptions.Asynchronous | System.IO.Pipes.PipeOptions.CurrentUserOnly);
                await pipe.WaitForConnectionAsync(activation.Token);
                if (await pipe.ReadAsync(new byte[1], activation.Token) > 0) ShowSettings();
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

    private async Task QuitAsync()
    {
        if (quitting) return;
        quitting = true;
        await activation.CancelAsync();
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
        lease?.Dispose();
        desktop.Shutdown();
    }
}
