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
    private TrayIcon? tray;
    private DispatcherTimer? timer;
    private ResidentMenu? menu;
    private Task initialization = Task.CompletedTask;
    private bool quitting;

    public override void Initialize() => Styles.Add(new FluentTheme());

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
            lease = Program.AcquireLease(root);
            var folder = Path.Combine(root, demo ? "demo" : "device");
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
            var failed = new Window { Title = "同期設定", SizeToContent = SizeToContent.WidthAndHeight,
                Content = new TextBlock { Margin = new Thickness(16), Text = "起動できません。起動中のアプリと保管先を確認してください。" } };
            failed.Closed += async (_, _) => await QuitAsync();
            failed.Show();
        }
    }

    private void ShowSettings()
    {
        if (quitting) return;
        settings!.Show();
        settings.Activate();
    }

    private void Refresh()
    {
        tray!.ToolTipText = AgentMenu.StatusText(host!.Snapshot);
        menu!.Refresh(host.Snapshot);
    }

    private async Task QuitAsync()
    {
        if (quitting) return;
        quitting = true;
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
