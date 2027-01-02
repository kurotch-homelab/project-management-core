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
    CancellationTokenSource? generationStop;
    Task currentJob = Task.CompletedTask;
    readonly DispatcherTimer generationTimer = new() { Interval = TimeSpan.FromSeconds(20) };
    readonly IDesktopUpdates? updates = DesktopUpdates.Create();
    DateTimeOffset nextUpdateCheck;
    DeviceProfile? profile;
    ActivityCollector? collector;
    ReportMaterials? materials;
    DateTimeOffset retry, heartbeat, lastTick;
    int failures;
    string currentStatus = "未登録", lastSuccess = "";
    public string Status => currentStatus;
    public event Action? Changed;
    bool closing;
    string displayedPlaces = "";
    readonly Dictionary<string, (string Label, int Mode)> edits = [];
    readonly Dictionary<string, TextBlock> counts = [];
    readonly StackPanel[] sections = Enumerable.Range(0, 4).Select(_ => new StackPanel { Spacing = 8 }).ToArray();
    readonly Button[] links = new Button[4]; readonly TextBlock[] titlesView = new TextBlock[4];
    readonly Func<CancellationToken, Task<CliState[]>> probe;
    readonly TextBlock topStatus = new() { TextWrapping = Avalonia.Media.TextWrapping.Wrap };
    readonly TextBox search = new() { Watermark = "作業場所を検索" }, model = new() { Watermark = "CLI の既定" };
    readonly ComboBox preference = new() { ItemsSource = new[] { "Claude", "Codex" }, SelectedIndex = 0 };
    IReadOnlyList<CliState> providers = [];
    int stage, page;
    bool ready;
    string Preferred => preference.SelectedIndex == 1 ? "codex" : "claude";
    IReadOnlyList<IReportWriter> Writers => ReportCli.Writers(providers, Preferred, model.Text?.Trim() ?? "");
    void LayoutSteps(int active)
    {
        stage = active; if (!ready) return;
        bool registered = profile?.Get("device") is { Length: > 0 };
        string[] titles = ["端末を登録", "読むログ", "作業場所", "文章生成・同期"];
        string[] done = ["登録済み・"+(profile?.Get("name") is {Length:>0} n?n:"作業端末"),
            string.Join("・",new[]{("Claude Code",claude.IsChecked),("Codex",codex.IsChecked)}.Where(x=>x.Item2==true).Select(x=>x.Item1)),
            "送信範囲を設定済み",""];
        int reached = registered ? (profile!.Get("since") == "" ? 1 : profile.Get("placesReviewed") == "" ? 2 : 3) : 0;
        for (int i = 0; i < 4; i++)
        {
            sections[i].IsVisible = i == stage;
            links[i].IsVisible = i <= reached && i != stage;
            titlesView[i].Text = (i + 1) + "　" + titles[i] + (i < reached && i != stage ? "　" + done[i] : "");
            titlesView[i].Opacity = i <= reached ? 1 : 0.65;
        }
        topStatus.IsVisible = registered || currentStatus != "未登録";
    }
    readonly CheckBox generation = new() { Content = "このPCで報告書の文章を作る" };
    readonly TextBlock cliState = new() { TextWrapping = Avalonia.Media.TextWrapping.Wrap };
    public static string Metadata(string key) => typeof(DeviceWindow).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
        .FirstOrDefault(a => a.Key == key)?.Value ?? "";
    static readonly string Version = typeof(DeviceWindow).Assembly.GetName().Version!.ToString();
    public DeviceWindow(string folder, ILoginModeStartup? loginStartup = null, Func<CancellationToken, Task<CliState[]>>? providerProbe = null)
    {
        probe = providerProbe ?? ReportCli.Probe;
        startup = loginStartup ?? LoginStartup.Create(Environment.ProcessPath!, false);
        this.folder = folder; Title = "端末の同期設定"; Width = 550; Height = 700; MinWidth = 340;
        Directory.CreateDirectory(folder);
        var saved = Path.Combine(folder, "origin");
        origin.Text = File.Exists(saved) ? File.ReadAllText(saved) : Metadata("AgentHubOrigin");
        since.Text = DateTime.Today.ToString("yyyy-MM-01");
        if (Uri.TryCreate(origin.Text, UriKind.Absolute, out _)) { try { Open(origin.Text!); } catch (FormatException) { } }
        var outer = new StackPanel { Spacing = 14, Margin = new Thickness(24) };
        outer.Children.Add(new TextBlock { Text = "端末の同期設定", FontSize = 24, FontWeight = Avalonia.Media.FontWeight.SemiBold });
        outer.Children.Add(topStatus);
        var content = outer; int index = 0;
        void Heading(string s)
        {
            int step = index++; links[step] = Button("変更", () => { LayoutSteps(step); return Task.CompletedTask; });
            var heading = new DockPanel { LastChildFill = true }; DockPanel.SetDock(links[step], Dock.Right); heading.Children.Add(links[step]);
            titlesView[step] = new TextBlock
            {
                FontSize = 17,
                FontWeight = Avalonia.Media.FontWeight.SemiBold,
                VerticalAlignment = VerticalAlignment.Center,
                TextWrapping = Avalonia.Media.TextWrapping.Wrap
            };
            heading.Children.Add(titlesView[step]);
            outer.Children.Add(new Separator()); outer.Children.Add(heading); content = sections[step]; outer.Children.Add(content);
        }
        Heading("1　端末を登録"); content.Children.Add(new TextBlock { Text = "接続先" }); content.Children.Add(origin);
        content.Children.Add(new TextBlock { Text = "端末名" }); content.Children.Add(name); content.Children.Add(new TextBlock { Text = "登録コード" }); content.Children.Add(code);
        content.Children.Add(Button("登録・再接続", async () =>
        {
            await StopGeneration(); var selected = DeviceProfile.ParseOrigin(origin.Text ?? "");
            if (profile?.Origin != selected) Open(selected.AbsoluteUri);
            await profile!.Register(code.Text ?? "", name.Text ?? "", stop.Token);
            code.Text = ""; File.WriteAllText(saved, selected.AbsoluteUri); heartbeat = retry = default;
            profile.Set("name", name.Text?.Trim() ?? "作業端末"); SetStatus("登録済み"); LayoutSteps(1); await Cycle();
        }));
        Heading("2　読むログを選択"); content.Children.Add(claude); content.Children.Add(codex);
        content.Children.Add(new TextBlock { Text = "収集開始日" }); content.Children.Add(since);
        content.Children.Add(Button("収集設定を保存", async () =>
        {
            if (profile == null || profile.Get("device") == "") throw new InvalidOperationException("先に登録してください。");
            if (!DateOnly.TryParseExact(since.Text, "yyyy-MM-dd", out var d) || d > DateOnly.FromDateTime(DateTime.Today)) throw new FormatException("開始日を確認してください。");
            if (profile.Get("since") != since.Text) { collector!.Reset(); materials!.Reset(); }
            profile.Set("since", since.Text!); profile.Set("claude", claude.IsChecked == true ? "on" : "off"); profile.Set("codex", codex.IsChecked == true ? "on" : "off");
            profile.RebuildUnsent(); LayoutSteps(2);
            await Cycle();
        }));
        Heading("3　送信する作業場所を選択");
        content.Children.Add(new TextBlock { TextWrapping = Avalonia.Media.TextWrapping.Wrap, Text = "「時間と報告書の素材」を選ぶと、依頼・報告の文章と自分のコミット件名を接続先に送ります。保存済みの素材は Web の作業場所から削除できます。" });
        content.Children.Add(search);
        search.TextChanged += async (_, _) => await Act(() => { page = 0; displayedPlaces = ""; Refresh(); return Task.CompletedTask; });
        content.Children.Add(Button("選択を保存して完了", async () =>
        {
            if (profile == null) return;
            foreach (var edit in edits.Values) if (!ActivityCollector.Valid(edit.Label.Trim()) || edit.Mode is < 0 or > 2) throw new FormatException();
            var forget = new List<string>();
            using (var tx = profile.Transaction())
            {
                foreach (var (key, edit) in edits)
                {
                    if (edit.Mode == 2) materials!.Reset(); else forget.Add(key);
                    profile.Run("UPDATE places SET enabled=$p0,label=$p1 WHERE k=$p2", edit.Mode, edit.Label.Trim(), key);
                    profile.Run("INSERT OR IGNORE INTO reviewed VALUES($p0)", key);
                }
                profile.Set("placesReviewed", "1"); tx.Commit();
            }
            edits.Clear(); profile.RebuildUnsent(); foreach (var key in forget) await profile.ForgetFolder(key, stop.Token);
            displayedPlaces = ""; Refresh(); LayoutSteps(3); await ShowProviders();
        })); content.Children.Add(places);
        Heading("4　文章生成・同期");
        content.Children.Add(Button("今すぐ同期", async () => { retry = default; await Cycle(); }));
        content.Children.Add(Button("Web を開く", OpenWeb));
        content.Children.Add(generation);
        generation.IsCheckedChanged += async (_, _) => await Act(async () =>
        {
            profile?.Set("generation", generation.IsChecked == true ? "on" : "off"); if (generation.IsChecked != true) await StopGeneration(); await ShowProviders();
        });
        content.Children.Add(cliState); content.Children.Add(new TextBlock { Text = "優先する CLI" }); content.Children.Add(preference);
        content.Children.Add(new TextBlock { Text = "モデル（任意）" }); content.Children.Add(model);
        preference.SelectionChanged += async (_, _) => { if (ready) await Act(() => { profile?.Set("provider", Preferred); return Task.CompletedTask; }); };
        model.LostFocus += async (_, _) => await Act(() => { profile?.Set("model", model.Text?.Trim() ?? ""); return Task.CompletedTask; });
        content.Children.Add(Button("生成環境を確認", ShowProviders));
        content.Children.Add(Button("試しに作る", async () =>
        {
            await ShowProviders();
            var writer = Writers.FirstOrDefault(); if (writer == null) { SetStatus("利用できる CLI がありません。ログイン状態を確認してください。"); return; }
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop.Token); limit.CancelAfter(TimeSpan.FromMinutes(2));
            SetStatus(await writer.Write("架空の検査が完了しました。この作業を一文で報告してください。", 4000, limit.Token));
        }));
        var login = new CheckBox { Content = "ログイン時に起動", IsChecked = startup.IsEnabledAsync(default).AsTask().GetAwaiter().GetResult() };
        login.IsCheckedChanged += async (_, _) => await Act(async () => await startup.SetEnabledAsync(login.IsChecked == true, stop.Token));
        content.Children.Add(login); content.Children.Add(new TextBlock { Text = "バージョン " + Version });
        if (updates != null) content.Children.Add(Button("更新を確認・適用", () => updates.Apply(stop.Token)));
        ready = true; LayoutSteps(profile?.Get("device") is not { Length: > 0 } ? 0 : profile.Get("since") == "" ? 1 : profile.Get("placesReviewed") == "" ? 2 : 3);
        Content = new ScrollViewer { Content = outer };
        if (stage == 3) Opened += async (_, _) => await Act(ShowProviders);
        Closing += (_, e) => { if (!closing) { e.Cancel = true; Hide(); } };
        KeyDown += (_, e) => { if (e.Key == Avalonia.Input.Key.Escape) { e.Handled = true; Hide(); } };
        timer.Tick += async (_, _) => await Tick(); timer.Start();
        generationTimer.Tick += async (_, _) => await Act(async () =>
        {
            if (!currentJob.IsCompleted || profile == null || profile.Get("device") == "" || profile.Get("expired") == "1" || profile.Get("generation") != "on") return;
            if (providers.Count == 0) await ShowProviders();
            var writers = Writers; if (writers.Count == 0) return;
            generationStop?.Dispose(); generationStop = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
            currentJob = RunGeneration(profile.Origin, writers, generationStop.Token);
        }, background: true);
        generationTimer.Start();
        System.Net.NetworkInformation.NetworkChange.NetworkAvailabilityChanged += NetworkChanged;
        Refresh();
        if (profile?.Get("device") is { Length: > 0 }) SetStatus(profile.Get("expired") == "1" ? "資格情報が失効しました。「端末を登録」の変更から再接続してください。" : "接続済み　未送信 " + profile.Rows("SELECT COUNT(*) FROM pending")[0][0] + " 件");
    }
    async Task StopGeneration() { if (generationStop != null) await generationStop.CancelAsync(); await currentJob; }
    async Task RunGeneration(Uri address, IReadOnlyList<IReportWriter> writers, CancellationToken token)
    {
        try
        {
            using var worker = new DeviceProfile(folder, address, http, vault);
            var job = new ReportGeneration(worker, writers); await job.Poll(token);
            if (job.LastError != null) SetStatus(job.LastError switch
            {
                "notSignedIn" => "CLI にログインしてください。",
                "limitReached" => "CLI の利用上限に達しました。",
                "notInstalled" => "CLI が見つかりません。",
                "failed" => "CLI の起動オプションまたは出力が対応していません。",
                _ => "文章生成を完了できません。"
            });
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception e) when (e is not OutOfMemoryException) { SetStatus("生成を完了できません。接続と生成環境を確認してください。"); }
    }
    async Task ShowProviders()
    {
        providers = await probe(stop.Token);
        cliState.Text = string.Join("\n", providers.Select(s => s.Provider + "　" + (!s.Installed ? "入っていません" : !s.SignedIn ? "ログインしてください" : s.Limitation == "" ? "使えます" : s.Limitation)));
    }
    void NetworkChanged(object? sender, System.Net.NetworkInformation.NetworkAvailabilityEventArgs e)
    { if (e.IsAvailable) Dispatcher.UIThread.Post(async () => { retry = default; await Tick(); }); }
    void Open(string address)
    {
        var next = new DeviceProfile(folder, DeviceProfile.ParseOrigin(address), http, vault);
        profile?.Dispose(); profile = next; lastSuccess = profile.Get("lastSync"); displayedPlaces = ""; edits.Clear(); collector = new(profile, FileIdentity.FromHandle); materials = new(profile, collector, FileIdentity.FromHandle);
        claude.IsChecked = profile.Get("claude") == "on"; codex.IsChecked = profile.Get("codex") == "on";
        generation.IsChecked = profile.Get("generation") == "on"; preference.SelectedIndex = profile.Get("provider") == "codex" ? 1 : 0; model.Text = profile.Get("model");
        since.Text = profile.Get("since") is { Length: > 0 } s ? s : DateTime.Today.ToString("yyyy-MM-01"); Refresh();
    }
    public Task OpenWeb() => profile == null ? Task.CompletedTask : new WebLauncher(profile.Origin).OpenAsync(stop.Token).AsTask();
    Button Button(string title, Func<Task> action)
    {
        var b = new Button { Content = title }; if (title is "登録・再接続" or "収集設定を保存" or "選択を保存して完了" or "試しに作る") b.Classes.Add("accent"); b.Click += async (_, _) => await Act(action); return b;
    }
    async Task Act(Func<Task> action, bool background = false)
    {
        if (closing) return;
        if (background) { if (!await gate.WaitAsync(0)) return; }
        else { try { await gate.WaitAsync(stop.Token); } catch (OperationCanceledException) { return; } }
        try { await action(); }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            SetStatus(e is ReportError re ? (re.Code == "notSignedIn" ? "CLI にログインしてください。" : re.Code == "limitReached" ? "CLI の利用上限に達しました。" : "CLI の起動オプションまたは出力を確認してください。") : e is FormatException or ArgumentException ? "入力内容を確認してください。" :
                e is HttpRequestException h && h.StatusCode == System.Net.HttpStatusCode.Gone ? "登録コードが無効または期限切れです。" :
                "処理できません。接続先・登録状態・保存先を確認してください。");
        }
        finally { gate.Release(); }
    }
    public Task Tick() => Act(Cycle, background: true);
    void SetStatus(string text)
    {
        currentStatus = updates?.Label == "更新があります" ? text + "　更新があります" : text; status.Text = currentStatus; topStatus.Text = currentStatus + (lastSuccess.Length > 0 ? "\n最終同期　" + lastSuccess : "");
        topStatus.IsVisible = text != "未登録"; Changed?.Invoke();
    }
    async Task Cycle()
    {
        if (updates != null && DateTimeOffset.UtcNow >= nextUpdateCheck)
        {
            nextUpdateCheck = DateTimeOffset.UtcNow.AddHours(6);
            try { await updates.Check(stop.Token); } catch (HttpRequestException) { }
        }
        if (profile == null || profile.Get("device") == "") { SetStatus("未登録"); return; }
        SetStatus("同期中"); var now = DateTimeOffset.UtcNow;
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
            lastSuccess = DateTime.Now.ToString("yyyy-MM-dd HH:mm"); profile.Set("lastSync", lastSuccess); failures = 0; SetStatus("接続済み　未送信 " + profile.Rows("SELECT COUNT(*) FROM pending")[0][0] + " 件");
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
        profile.Run("CREATE TABLE IF NOT EXISTS reviewed(place TEXT PRIMARY KEY)");
        var all = profile.Rows("SELECT k,label,enabled,(SELECT count(*) FROM seen WHERE place=k),COALESCE((SELECT MAX(t) FROM seen WHERE place=k),0),EXISTS(SELECT 1 FROM reviewed WHERE place=k) FROM places ORDER BY label,k");
        var filtered = all.Where(r => r[1].Contains(search.Text ?? "", StringComparison.CurrentCultureIgnoreCase)).ToList();
        const int perPage = 8; page = Math.Clamp(page, 0, Math.Max(0, (filtered.Count - 1) / perPage));
        var rows = filtered.Skip(page * perPage).Take(perPage).ToList();
        var signature = System.Text.Json.JsonSerializer.Serialize(new { rows, page, total = filtered.Count, undecided = all.Count(r => r[5] == "0" && r[2] == "0") });
        if (signature == displayedPlaces) return;
        displayedPlaces = signature; places.Children.Clear(); counts.Clear();
        places.Children.Add(new TextBlock { Text = "まだ選んでいない場所 " + all.Count(r => r[5] == "0" && r[2] == "0") + " 件" });
        if (rows.Count == 0) places.Children.Add(new TextBlock
        {
            TextWrapping = Avalonia.Media.TextWrapping.Wrap,
            Text = "対象期間のログから作業場所が見つかると、ここで送信範囲を選べます。"
        });
        foreach (var row in rows)
        {
            var key = row[0]; bool edited = edits.TryGetValue(key, out var draft);
            var label = new TextBox { Text = edited ? draft.Label : row[1], MinWidth = 90 };
            var allowed = new ComboBox
            {
                ItemsSource = new[] { "送らない", "時間だけ", "時間と報告書の素材" },
                SelectedIndex = edited ? draft.Mode : row[2] == "0" && row[5] == "0" ? -1 : int.Parse(row[2]),
                PlaceholderText = "選んでください"
            };
            void Change() { edits[key] = (label.Text ?? "", Math.Max(0, allowed.SelectedIndex)); }
            label.TextChanged += (_, _) => { if (label.Text != row[1] || edits.ContainsKey(key)) Change(); }; allowed.SelectionChanged += (_, _) => Change();
            var grid = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto"), ColumnSpacing = 10 };
            grid.Children.Add(label); Grid.SetColumn(allowed, 1); grid.Children.Add(allowed);
            places.Children.Add(grid);
            places.Children.Add(new TextBlock
            {
                Text = row[3] + " 件　最近の記録：" + (row[4] == "0" ? "なし" : DateTimeOffset.FromUnixTimeSeconds(long.Parse(row[4])).LocalDateTime.ToString("yyyy-MM-dd")),
                FontSize = 12,
                Margin = new Thickness(0, 0, 0, 5)
            });
        }
        if (filtered.Count > perPage)
        {
            var nav = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
            var prev = Button("前へ", () => { page--; Refresh(); return Task.CompletedTask; }); prev.IsEnabled = page > 0;
            var next = Button("次へ", () => { page++; Refresh(); return Task.CompletedTask; }); next.IsEnabled = (page + 1) * perPage < filtered.Count;
            nav.Children.Add(prev); nav.Children.Add(new TextBlock { Text = (page + 1) + " / " + ((filtered.Count + perPage - 1) / perPage) }); nav.Children.Add(next); places.Children.Add(nav);
        }
    }
    public async Task Finish()
    {
        closing = true; timer.Stop(); generationTimer.Stop(); System.Net.NetworkInformation.NetworkChange.NetworkAvailabilityChanged -= NetworkChanged;
        await stop.CancelAsync(); await StopGeneration(); generationStop?.Dispose(); await gate.WaitAsync(); profile?.Dispose(); http.Dispose(); Close();
    }
}
