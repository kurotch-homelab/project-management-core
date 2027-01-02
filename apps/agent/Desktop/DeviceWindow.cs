using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Threading;
using System.Reflection;
using ProjectManagement.Agent.Platform;
using ProjectManagement.Agent.Sync;

namespace ProjectManagement.Agent.Desktop;

internal sealed class DeviceWindow : Window
{
    readonly string folder;
    readonly HttpClient http = new(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(20) };
    readonly CredentialStore vault = CredentialStore.Create();
    readonly TextBox origin = new() { Watermark = "https://…" }, code = new() { Watermark = "登録コード" }, name = new() { Text = "作業端末" };
    readonly TextBox since = new() { Watermark = "YYYY-MM-DD" };
    readonly TextBlock status = new() { TextWrapping = Avalonia.Media.TextWrapping.Wrap };
    readonly StackPanel places = new() { Spacing = 6 };
    readonly CheckBox claude = new() { Content = "Claude Code" }, codex = new() { Content = "Codex" };
    readonly ILoginModeStartup startup;
    readonly SemaphoreSlim gate = new(1, 1);
    readonly CancellationTokenSource stop = new();
    readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromSeconds(30) };
    readonly DispatcherTimer generationTimer = new() { Interval = TimeSpan.FromSeconds(20) };
    readonly IDesktopUpdates? updates = DesktopUpdates.Create();
    DateTimeOffset nextUpdateCheck;
    DeviceProfile? profile;
    ActivityCollector? collector;
    ReportMaterials? materials;
    DateTimeOffset retry, heartbeat, lastTick;
    int failures;
    string currentStatus = "未登録";
    public string Status => currentStatus;
    public event Action? Changed;
    bool closing;
    string displayedPlaces = "";
    readonly Dictionary<string, TextBlock> counts = [];
    readonly CheckBox generation = new() { Content = "このPCで報告書の文章を作る" };
    readonly TextBlock cliState = new() { TextWrapping = Avalonia.Media.TextWrapping.Wrap };
    public static string Metadata(string key) => typeof(DeviceWindow).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
        .FirstOrDefault(a => a.Key == key)?.Value ?? "";
    static readonly string Version = typeof(DeviceWindow).Assembly.GetName().Version!.ToString();
    public DeviceWindow(string folder, ILoginModeStartup? loginStartup = null)
    {
        startup = loginStartup ?? LoginStartup.Create(Environment.ProcessPath!, false);
        this.folder = folder; Title = "端末の同期設定"; Width = 550; Height = 700; MinWidth = 340;
        Directory.CreateDirectory(folder);
        var saved = Path.Combine(folder, "origin");
        origin.Text = File.Exists(saved) ? File.ReadAllText(saved) : Metadata("AgentHubOrigin");
        since.Text = DateTime.Today.ToString("yyyy-MM-01");
        if (Uri.TryCreate(origin.Text, UriKind.Absolute, out _)) { try { Open(origin.Text!); } catch (FormatException) { } }
        var content = new StackPanel { Spacing = 8, Margin = new Thickness(18) };
        void Heading(string s) => content.Children.Add(new TextBlock { Text = s, FontSize = 18 });
        Heading("1　端末を登録"); content.Children.Add(new TextBlock { Text = "接続先" }); content.Children.Add(origin);
        content.Children.Add(new TextBlock { Text = "端末名" }); content.Children.Add(name); content.Children.Add(code);
        content.Children.Add(Button("登録・再接続", async () =>
        {
            var selected = DeviceProfile.ParseOrigin(origin.Text ?? "");
            if (profile?.Origin != selected) Open(selected.AbsoluteUri);
            await profile!.Register(code.Text ?? "", name.Text ?? "", stop.Token);
            code.Text = ""; File.WriteAllText(saved, selected.AbsoluteUri); heartbeat = retry = default;
            SetStatus("登録済み"); await Cycle();
        }));
        Heading("2　読むログを選択"); content.Children.Add(claude); content.Children.Add(codex);
        content.Children.Add(new TextBlock { Text = "収集開始日" }); content.Children.Add(since);
        content.Children.Add(Button("収集設定を保存", async () =>
        {
            if (profile == null || profile.Get("device") == "") throw new InvalidOperationException("先に登録してください。");
            if (!DateOnly.TryParseExact(since.Text, "yyyy-MM-dd", out var d) || d > DateOnly.FromDateTime(DateTime.Today)) throw new FormatException("開始日を確認してください。");
            if (profile.Get("since") != since.Text) { collector!.Reset(); materials!.Reset(); }
            profile.Set("since", since.Text!); profile.Set("claude", claude.IsChecked == true ? "on" : "off"); profile.Set("codex", codex.IsChecked == true ? "on" : "off");
            profile.RebuildUnsent();
            await Cycle();
        }));
        Heading("3　送信する作業場所を選択");
        content.Children.Add(new TextBlock { TextWrapping = Avalonia.Media.TextWrapping.Wrap, Text = "「時間と報告書の素材」を選ぶと、依頼・報告の文章と自分のコミット件名を接続先に送ります。保存済みの素材は Web の作業場所から削除できます。" });
        content.Children.Add(places);
        Heading("4　同期状態"); content.Children.Add(status);
        content.Children.Add(Button("今すぐ同期", async () => { retry = default; await Cycle(); }));
        content.Children.Add(Button("Web を開く", OpenWeb));
        content.Children.Add(generation);
        generation.IsCheckedChanged += async (_, _) => await Act(async () =>
        {
            profile?.Set("generation", generation.IsChecked == true ? "on" : "off"); await ShowProviders();
        });
        content.Children.Add(cliState);
        content.Children.Add(Button("生成環境を確認", ShowProviders));
        content.Children.Add(Button("試しに作る", async () =>
        {
            await ShowProviders();
            if (ReportCli.VerifiedWriters.Count == 0) SetStatus("安全に実行できる CLI がありません。生成を保留しました。");
        }));
        var login = new CheckBox { Content = "ログイン時に起動", IsChecked = startup.IsEnabledAsync(default).AsTask().GetAwaiter().GetResult() };
        login.IsCheckedChanged += async (_, _) => await Act(async () => await startup.SetEnabledAsync(login.IsChecked == true, stop.Token));
        content.Children.Add(login); content.Children.Add(new TextBlock { Text = "バージョン " + Version });
        if (updates != null) content.Children.Add(Button("更新を確認・適用", () => updates.Apply(stop.Token)));
        Content = new ScrollViewer { Content = content };
        Closing += (_, e) => { if (!closing) { e.Cancel = true; Hide(); } };
        KeyDown += (_, e) => { if (e.Key == Avalonia.Input.Key.Escape) { e.Handled = true; Hide(); } };
        timer.Tick += async (_, _) => await Tick(); timer.Start();
        generationTimer.Tick += async (_, _) => await Act(async () =>
        {
            if (profile != null && profile.Get("device") != "" && profile.Get("expired") != "1")
                await new ReportGeneration(profile, ReportCli.VerifiedWriters).Poll(stop.Token);
        }, background: true);
        generationTimer.Start();
        System.Net.NetworkInformation.NetworkChange.NetworkAvailabilityChanged += NetworkChanged;
        Refresh();
    }
    async Task ShowProviders()
    {
        var states = await ReportCli.Probe(stop.Token);
        cliState.Text = string.Join("\n", states.Select(s => s.Provider + "：" + (!s.Installed ? "未検出" :
            (s.SignedIn ? "ログイン済み" : "未ログインまたは確認できません") + "。" + s.Limitation)));
    }
    void NetworkChanged(object? sender, System.Net.NetworkInformation.NetworkAvailabilityEventArgs e)
    { if (e.IsAvailable) Dispatcher.UIThread.Post(async () => { retry = default; await Tick(); }); }
    void Open(string address)
    {
        var next = new DeviceProfile(folder, DeviceProfile.ParseOrigin(address), http, vault);
        profile?.Dispose(); profile = next; displayedPlaces = ""; collector = new(profile, FileIdentity.FromHandle); materials = new(profile, collector, FileIdentity.FromHandle);
        claude.IsChecked = profile.Get("claude") == "on"; codex.IsChecked = profile.Get("codex") == "on";
        generation.IsChecked = profile.Get("generation") == "on";
        since.Text = profile.Get("since") is { Length: > 0 } s ? s : DateTime.Today.ToString("yyyy-MM-01"); Refresh();
    }
    public Task OpenWeb() => profile == null ? Task.CompletedTask : new WebLauncher(profile.Origin).OpenAsync(stop.Token).AsTask();
    Button Button(string title, Func<Task> action)
    {
        var b = new Button { Content = title }; b.Click += async (_, _) => await Act(action); return b;
    }
    async Task Act(Func<Task> action, bool background = false)
    {
        if (closing) return;
        if (background) { if (!await gate.WaitAsync(0)) return; }
        else { try { await gate.WaitAsync(stop.Token); } catch (OperationCanceledException) { return; } }
        try { await action(); }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            SetStatus(e is FormatException or ArgumentException ? "入力内容を確認してください。" :
                e is HttpRequestException h && h.StatusCode == System.Net.HttpStatusCode.Gone ? "登録コードが無効または期限切れです。" :
                "処理できません。接続先・登録状態・保存先を確認してください。");
        }
        finally { gate.Release(); }
    }
    public Task Tick() => Act(Cycle, background: true);
    void SetStatus(string text) { currentStatus = updates?.Label == "更新があります" ? text + "　更新があります" : text; status.Text = currentStatus; Changed?.Invoke(); }
    async Task Cycle()
    {
        if (updates != null && DateTimeOffset.UtcNow >= nextUpdateCheck)
        {
            nextUpdateCheck = DateTimeOffset.UtcNow.AddHours(6);
            try { await updates.Check(stop.Token); } catch (HttpRequestException) { }
        }
        if (profile == null || profile.Get("device") == "") { SetStatus("未登録"); return; }
        var now = DateTimeOffset.UtcNow;
        if (now - lastTick > TimeSpan.FromSeconds(75)) retry = default; lastTick = now;
        long from = new DateTimeOffset(DateTime.ParseExact(profile.Get("since") is { Length: > 0 } s ? s : DateTime.Today.ToString("yyyy-MM-01"),
            "yyyy-MM-dd", null, System.Globalization.DateTimeStyles.AssumeLocal)).ToUnixTimeSeconds();
        await Task.Run(() =>
        {
            foreach (var source in new[] { "claude", "codex" }) if (profile.Get(source) == "on")
                collector!.Collect(source, ActivityCollector.Root(source), from, now.ToUnixTimeSeconds(), stop.Token);
            collector!.Queue(from);
        }, stop.Token);
        Refresh();
        if (profile.Get("expired") == "1" || DateTimeOffset.Parse(profile.Get("expiry")) <= now) { SetStatus("資格情報が期限切れです。再接続してください。"); return; }
        if (now < retry) { SetStatus("回線の再接続を待っています"); return; }
        try
        {
            if (now >= heartbeat) { await profile.Status(Version, stop.Token); heartbeat = now.AddMinutes(5); }
            await profile.Send(stop.Token);
            await Task.Run(async () =>
            {
                foreach (var source in new[] { "claude", "codex" }) if (profile.Get(source) == "on")
                    await materials!.Scan(source, ActivityCollector.Root(source), from, now.ToUnixTimeSeconds(), stop.Token);
                await materials!.Commits(from, stop.Token);
            }, stop.Token);
            failures = 0; SetStatus("接続済み　未送信 " + profile.Rows("SELECT COUNT(*) FROM pending")[0][0] + " 件");
        }
        catch (HttpRequestException)
        {
            retry = now.AddSeconds(Math.Min(900, 30 * Math.Pow(2, Math.Min(failures++, 5))));
            SetStatus(profile.Get("expired") == "1" ? "資格情報が失効しました。再接続してください。" : "接続できません。自動で再送します。");
        }
    }
    void Refresh()
    {
        if (profile == null) { SetStatus("未登録"); return; }
        var rows = profile.Rows("SELECT k,label,enabled,(SELECT count(*) FROM seen WHERE place=k) FROM places ORDER BY label,k");
        var signature = System.Text.Json.JsonSerializer.Serialize(rows.Select(r => r[..3]));
        if (signature == displayedPlaces) { foreach (var r in rows) counts[r[0]].Text = r[3] + " 件"; return; }
        displayedPlaces = signature; places.Children.Clear(); counts.Clear();
        if (rows.Count == 0) places.Children.Add(new TextBlock
        {
            TextWrapping = Avalonia.Media.TextWrapping.Wrap,
            Text = "対象期間のログから作業場所が見つかると、ここで送信範囲を選べます。"
        });
        foreach (var row in rows)
        {
            var label = new TextBox { Text = row[1] };
            var allowed = new ComboBox { ItemsSource = new[] { "送らない", "時間だけ", "時間と報告書の素材" }, SelectedIndex = int.Parse(row[2]) };
            counts[row[0]] = new TextBlock { Text = row[3] + " 件" };
            places.Children.Add(label); places.Children.Add(counts[row[0]]); places.Children.Add(allowed);
            places.Children.Add(Button("作業場所を保存", async () =>
            {
                var value = label.Text?.Trim() ?? ""; if (!ActivityCollector.Valid(value) || Path.IsPathRooted(value) || value.Contains('\\')) throw new FormatException();
                if (allowed.SelectedIndex == 2 && row[2] != "2") materials!.Reset();
                profile.Run("UPDATE places SET enabled=$p0,label=$p1 WHERE k=$p2", allowed.SelectedIndex, value, row[0]);
                if (allowed.SelectedIndex != 2 && row[2] == "2") await profile.ForgetFolder(row[0], stop.Token);
                profile.RebuildUnsent();
                await Cycle();
            }));
        }
        SetStatus(profile.Get("device") == "" ? "未登録" : "登録済み");
    }
    public async Task Finish()
    {
        closing = true; timer.Stop(); generationTimer.Stop(); System.Net.NetworkInformation.NetworkChange.NetworkAvailabilityChanged -= NetworkChanged;
        await stop.CancelAsync(); await gate.WaitAsync(); profile?.Dispose(); http.Dispose(); Close();
    }
}
