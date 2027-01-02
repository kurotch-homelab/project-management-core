using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Threading;
using System.Reflection;
using static ProjectManagement.Agent.Contracts.DeviceLabels;
using ProjectManagement.Agent.Platform;
using ProjectManagement.Agent.Sync;

namespace ProjectManagement.Agent.Desktop;

internal sealed class DeviceWindow : Window
{
    readonly string folder;
    readonly HttpClient http;
    readonly ProjectManagement.Agent.Contracts.IDeviceCredentialStore vault;
    readonly TextBox origin = new() { Watermark = "https://…" }, code = new() { Watermark = Label("code") }, name = new() { Text = "作業端末" };
    readonly TextBox since = new() { Watermark = "YYYY-MM-DD" };
    static TextBlock Feedback() => new() { IsVisible=false, TextWrapping=Avalonia.Media.TextWrapping.Wrap };
    static void Explain(TextBlock field,string message) { field.Text=message; field.IsVisible=message.Length>0; }
    readonly TextBlock originError=Feedback(), nameError=Feedback(), codeError=Feedback(), dateError=Feedback(), sourceError=Feedback(), selectionNotice=Feedback(), noPlaces=Feedback(), updateResult=Feedback();
    readonly Dictionary<string,TextBlock> labelErrors=[];
    static string CredentialMessage(string? reason) => reason switch {
        "expired"=>"期限が切れました。Web の「端末」でこの端末の「" + Label("reconnect") + "」を選び、新しいコードを入れてください。",
        "revoked"=>"この端末は Web で取り消されました。使うときは、Web の「" + Label("add") + "」で登録し直し、送る場所を選び直してください。",
        _=>"この端末を確かめられませんでした。接続先を確かめ、Web の「端末」に一覧があれば「" + Label("reconnect") + "」、なければ「" + Label("add") + "」を選んでください。"
    };
    readonly StackPanel places = new() { Spacing = 6 };
    readonly CheckBox claude = new() { Content = Label("claude") }, codex = new() { Content = Label("codex") };
    readonly ILoginModeStartup startup;
    readonly SemaphoreSlim gate = new(1, 1);
    readonly CancellationTokenSource stop = new();
    CancellationTokenSource? cycleStop;
    DateTimeOffset materialsDue, timeNotBefore, materialsNotBefore;
    CancellationTokenSource? materialStop;
    Task materialTask = Task.CompletedTask;
    DeviceProfile? materialProfile;
    ReportMaterials? materialReader;
    readonly DispatcherTimer materialTimer = new() { Interval = TimeSpan.FromSeconds(37) };
    int materialFailures;
    string materialState = "", timeState = "";
    readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromSeconds(30) };
    CancellationTokenSource? generationStop;
    Task currentJob = Task.CompletedTask;
    readonly DispatcherTimer generationTimer = new() { Interval = TimeSpan.FromSeconds(20) };
    readonly IDesktopUpdates? updates = DesktopUpdates.Create();
    readonly TimeProvider time; readonly Func<string, string> logRoot;
    DateTimeOffset nextUpdateCheck, nextProbe;
    int undecided;
    readonly TextBlock generationStatus = new() { TextWrapping = Avalonia.Media.TextWrapping.Wrap };
    DeviceProfile? profile;
    ActivityCollector? collector;
    ReportMaterials? materials;
    DateTimeOffset retry, heartbeat, lastTick;
    int failures;
    string currentStatus = "未登録", lastSuccess = "";
    public string Status => currentStatus;
    public event Action? Changed;
    bool closing; int permissionChanges;
    string displayedPlaces = "", appliedSearch = "";
    readonly Dictionary<string, (string Label, int Mode)> edits = [];
    readonly Dictionary<string, TextBlock> counts = [];
    readonly StackPanel[] sections = Enumerable.Range(0, 4).Select(_ => new StackPanel { Spacing = 8 }).ToArray();
    readonly Button[] links = new Button[4]; readonly TextBlock[] titlesView = new TextBlock[4];
    readonly Func<CancellationToken, Task<CliState[]>> probe;
    readonly TextBlock topStatus = new() { TextWrapping = Avalonia.Media.TextWrapping.Wrap };
    readonly TextBox search = new() { Watermark = "作業場所を検索" }, model = new() { Watermark = "選んだツールの既定" };
    readonly ComboBox preference = new() { ItemsSource = new[] { Label("claude"), Label("codex") }, SelectedIndex = 0 };
    IReadOnlyList<CliState> providers = [];
    int stage, page;
    bool ready, missingCredential;
    string Preferred => preference.SelectedIndex == 1 ? "codex" : "claude";
    IReadOnlyList<IReportWriter> Writers => ReportCli.Writers(providers, Preferred, model.Text?.Trim() ?? "");
    static string RedactionGuide(string heading) {
        using var stream=typeof(DeviceWindow).Assembly.GetManifestResourceStream("ReportTextGuide")!;
        using var reader=new StreamReader(stream);
        var lines=reader.ReadToEnd().ReplaceLineEndings("\n").Split('\n');
        return string.Join("\n",lines.SkipWhile(line=>line!=heading).Skip(1)
            .TakeWhile(line=>!line.StartsWith("#",StringComparison.Ordinal))
            .Select(line=>line.StartsWith("- ",StringComparison.Ordinal)?"・"+line[2..]:line)).Trim();
    }
    void LayoutSteps(int active)
    {
        stage = active; if (!ready) return;
        bool registered = !missingCredential && profile?.Get("device") is { Length: > 0 };
        string[] titles = ["端末を登録", "読むログ", Label("workspaces"), "文章生成・同期"];
        string[] done = ["登録済み・"+(profile?.Get("name") is {Length:>0} n?n:"作業端末"),
            string.Join("・",new[]{(Label("claude"),claude.IsChecked),(Label("codex"),codex.IsChecked)}.Where(x=>x.Item2==true).Select(x=>x.Item1)),
            undecided == 0 ? "送信範囲を設定済み" : $"まだ選んでいない場所 {undecided} 件",""];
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
    static string Version => DeviceProfile.Version;
    public DeviceWindow(string folder, ILoginModeStartup? loginStartup = null, Func<CancellationToken, Task<CliState[]>>? providerProbe = null, HttpMessageHandler? transport = null, ProjectManagement.Agent.Contracts.IDeviceCredentialStore? credentials = null, TimeProvider? clock = null, Func<string, string>? sourceRoot = null, Func<Task>? removeLocal = null)
    {
        probe = providerProbe ?? ReportCli.Probe; time = clock ?? TimeProvider.System; logRoot = sourceRoot ?? ActivityCollector.Root;
        http = new HttpClient(transport ?? new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(20) };
        vault = credentials ?? CredentialStore.Create();
        startup = loginStartup ?? LoginStartup.Create(Environment.ProcessPath!, false);
        this.folder = folder; Title = "案件管理"; Width = 550; Height = 700; MinWidth = 340;
        Directory.CreateDirectory(folder);
        var saved = Path.Combine(folder, "origin");
        origin.Text = File.Exists(saved) ? File.ReadAllText(saved) : Metadata("AgentHubOrigin");
        since.Text = DateTime.Today.ToString("yyyy-MM-01", System.Globalization.CultureInfo.InvariantCulture);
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
        Heading("1　端末を登録"); content.Children.Add(new TextBlock { Text = Label("origin") }); content.Children.Add(origin); content.Children.Add(originError);
        content.Children.Add(new TextBlock { Text = "端末名" }); content.Children.Add(name); content.Children.Add(nameError); content.Children.Add(new TextBlock { Text = Label("code") }); content.Children.Add(code); content.Children.Add(codeError);
        content.Children.Add(Button("登録・再接続", async () =>
        {
            Explain(originError,"");Explain(codeError,"");Explain(nameError,"");
            Uri selected;
            try { selected=DeviceProfile.ParseOrigin(origin.Text??""); }
            catch(FormatException) {Explain(originError,"接続先には HTTPS のサーバーのアドレスを、パスやクエリを付けずに入力してください。");return;}
            await StopGeneration(); await StopMaterials();
            try {

            if (profile?.Origin != selected)
            {
                using (var candidate = new DeviceProfile(folder, selected, http, vault))
                    await candidate.Register(code.Text ?? "", name.Text ?? "", stop.Token);
                Open(selected.AbsoluteUri);
            }
            else await profile.Register(code.Text ?? "", name.Text ?? "", stop.Token);
            }
            catch(ArgumentException e) when(e.ParamName is "code" or "name") {
                Explain(e.ParamName=="code"?codeError:nameError,e.ParamName=="code"?"Web で発行した20文字の登録コードを入力してください。":"端末名を1〜60文字で入力してください。");return;
            }
            catch(HttpRequestException e) when(e.StatusCode==System.Net.HttpStatusCode.Gone) {
                Explain(codeError,"登録コードが無効または" + Label("expired") + "です。Web で新しいコードを発行してください。");return;
            }
            catch(Exception e) when(e is HttpRequestException or OperationCanceledException) {
                Explain(originError,"登録できませんでした。接続先と通信状態を確認し、もう一度「登録・再接続」を押してください。");return;
            }
            missingCredential = false;
            lastSuccess=profile!.Get("lastSync");timeState=profile.Get("timeState");edits.Clear();displayedPlaces="";
            code.Text = ""; File.WriteAllText(saved, selected.AbsoluteUri); heartbeat = retry = default;
            profile!.Set("name", name.Text?.Trim() ?? "作業端末"); SetStatus("登録済み"); LayoutSteps(1); await Cycle();
        }));
        Heading("2　読むログを選択"); content.Children.Add(claude); content.Children.Add(codex); content.Children.Add(sourceError);
        content.Children.Add(new TextBlock { Text = "収集開始日" }); content.Children.Add(since); content.Children.Add(dateError);
        content.Children.Add(Button("収集設定を保存", async () =>
        {
            await StopMaterials();
            if (profile == null || profile.Get("device") == "") throw new InvalidOperationException("先に登録してください。");
            Explain(dateError,"");Explain(sourceError,"");
            if(claude.IsChecked!=true && codex.IsChecked!=true) {Explain(sourceError,"読むログを1つ以上選んでください。");return;}
            if (!DateOnly.TryParseExact(since.Text, "yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None, out var d) || d > DateOnly.FromDateTime(DateTime.Today)) {Explain(dateError,"収集開始日は今日以前の日付を YYYY-MM-DD で入力してください。");return;}
            using (var permissions = profile.Transaction())
            {
                if (profile.Get("since") != since.Text) { collector!.Reset(); materials!.Reset(); }
                profile.Set("since", since.Text!); profile.Set("claude", claude.IsChecked == true ? "on" : "off"); profile.Set("codex", codex.IsChecked == true ? "on" : "off");
                profile.Set("reconcile", "1"); permissions.Commit();
            }
            retry = materialsDue = default; profile.RebuildUnsent(); LayoutSteps(2);
            await Cycle();
        }));
        Heading("3　送信する作業場所を選択");
        content.Children.Add(new TextBlock { TextWrapping = Avalonia.Media.TextWrapping.Wrap, Text = "作業場所名は接続先に送られます。ホスト名を含む場合は保存前に変更できます。「" + Label("materials") + "」を選ぶと、依頼・報告の文章と自分のコミット件名を接続先に送ります。" + "\n\n" + RedactionGuide("## 送信前の伏せ字") });
        content.Children.Add(new Expander { Header = "伏せ字の対象と限界", HorizontalContentAlignment = Avalonia.Layout.HorizontalAlignment.Stretch,
            Content = new TextBlock { TextWrapping = Avalonia.Media.TextWrapping.Wrap, Text = RedactionGuide("### 自動処理の限界") } });
        content.Children.Add(search);
        search.TextChanged += async (_, _) => await Act(() =>
        {
            var query = search.Text ?? "";
            if (query != appliedSearch) { appliedSearch = query; page = 0; Refresh(); }
            return Task.CompletedTask;
        });
        content.Children.Add(selectionNotice);
        content.Children.Add(Button("選択を保存して完了", async () =>
        {
            await StopMaterials();
            if (profile == null) return;
            foreach(var (key, edit) in edits) if(!ActivityCollector.Valid(edit.Label.Trim())) {
                search.Text = appliedSearch = "";
                Refresh(key);
                var error = labelErrors[key];
                Explain(error, "作業場所名はパスや制御文字を含まない1〜200文字で入力してください。");
                Dispatcher.UIThread.Post(() => error.BringIntoView(), DispatcherPriority.Loaded);
                return;
            }
            retry = materialsDue = default;
            var forget = new List<string>();
            using (var tx = profile.Transaction())
            {
                foreach (var (key, edit) in edits)
                {
                    if(edit.Mode<0) {profile.Run("UPDATE places SET label=$p0 WHERE k=$p1",ActivityCollector.SafeLabel(edit.Label.Trim()),key);continue;}
                    profile.Run("DELETE FROM previous_permission WHERE place=$p0",key);
                    if (edit.Mode == 2) materials!.Reset(); else forget.Add(key);
                    profile.Run("UPDATE places SET enabled=$p0,label=$p1 WHERE k=$p2", edit.Mode, ActivityCollector.SafeLabel(edit.Label.Trim()), key);
                    profile.Run("INSERT OR IGNORE INTO reviewed VALUES($p0)", key);
                }
                profile.Set("placesReviewed", "1"); profile.Set("reconcile", "1"); tx.Commit();
            }
            edits.Clear(); profile.RebuildUnsent(); foreach (var key in forget) await profile.ForgetFolder(key, stop.Token);
            displayedPlaces = ""; Refresh(); LayoutSteps(3); await ShowProviders();
        })); content.Children.Add(places);
        Heading("4　文章生成・同期"); content.Children.Add(noPlaces);
        content.Children.Add(Button("今すぐ同期", async () => { profile?.ResumeRecovery(); profile?.Set("materialUpdate", ""); retry = heartbeat = materialsDue = default; await Cycle(true); }));
        content.Children.Add(Button("Web を開く", OpenWeb));
        content.Children.Add(generation);
        generation.IsCheckedChanged += async (_, _) => await Act(async () =>
        {
            profile?.Set("generation", generation.IsChecked == true ? "on" : "off"); if (generation.IsChecked != true) await StopGeneration(); await ShowProviders();
        });
        content.Children.Add(generationStatus); content.Children.Add(cliState); content.Children.Add(new TextBlock { Text = Label("preferred") }); content.Children.Add(preference);
        content.Children.Add(new TextBlock { Text = "モデル（任意）" }); content.Children.Add(model);
        preference.SelectionChanged += async (_, _) => { if (ready) await Act(() => { profile?.Set("provider", Preferred); return Task.CompletedTask; }); };
        model.LostFocus += async (_, _) => await Act(() => { profile?.Set("model", model.Text?.Trim() ?? ""); return Task.CompletedTask; });
        content.Children.Add(Button("生成環境を確認", ShowProviders));
        content.Children.Add(Button("試しに作る", async () =>
        {
            await ShowProviders();
            var writer = Writers.FirstOrDefault(); if (writer == null) { generationStatus.Text = "Claude Code と Codex を利用できません。ログイン状態を確認してください。"; return; }
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop.Token); limit.CancelAfter(TimeSpan.FromMinutes(2));
            try { generationStatus.Text = await writer.Write("架空の検査が完了しました。この作業を一文で報告してください。", 4000, limit.Token); } catch (ReportError e) { generationStatus.Text = GenerationMessage(e.Code); }
        }));
        var login = new CheckBox { Content = "ログイン時に起動", IsChecked = startup.IsEnabledAsync(default).AsTask().GetAwaiter().GetResult() };
        login.IsCheckedChanged += async (_, _) => await Act(async () => await startup.SetEnabledAsync(login.IsChecked == true, stop.Token));
        content.Children.Add(login); content.Children.Add(new TextBlock { Text = Label("version") + " " + Version });
        if (updates != null) {content.Children.Add(Button("更新を確認・適用", async () => {await updates.Apply(stop.Token);Explain(updateResult,updates.Label); }));content.Children.Add(updateResult);}
        ready = true; LayoutSteps(profile?.Get("device") is not { Length: > 0 } ? 0 : profile.Get("since") == "" ? 1 : profile.Get("placesReviewed") == "" ? 2 : 3);
        if (removeLocal != null) outer.Children.Add(new RemovalPrompt(removeLocal));
        Content = new ScrollViewer { Content = outer };
        Opened += async (_, _) => { if (stage == 3) await Act(ShowProviders); };
        Closing += (_, e) => { if (!closing) { e.Cancel = true; Hide(); } };
        KeyDown += (_, e) => { if (e.Key == Avalonia.Input.Key.Escape) { e.Handled = true; Hide(); } };
        timer.Tick += async (_, _) => await Tick(); timer.Start();
        materialTimer.Tick += async (_, _) => { if (time.GetUtcNow() >= materialsDue && time.GetUtcNow() >= materialsNotBefore) await Tick(); }; materialTimer.Start();
        generationTimer.Tick += async (_, _) => await GenerationTick();
        generationTimer.Start();
        System.Net.NetworkInformation.NetworkChange.NetworkAvailabilityChanged += NetworkChanged;
        Refresh();
        if (profile?.Get("device") is { Length: > 0 }) SetStatus(profile.Get("expired") == "1" ? CredentialMessage(profile.Get("credentialReason")) : timeState.Length>0?timeState:"サーバーとの接続は未確認です。");
    }
    internal async Task CheckStoredRegistration()
    {
        if (profile == null || profile.Get("device") == "") return;
        var account = profile.Get("vault");
        try { if (account.Length > 0 && await vault.ReadAsync(account, stop.Token) != null) return; }
        catch (IOException)
        {
            missingCredential = true;
            SetStatus("資格情報を読み取れません。OS の保管先のロックを解除して再起動するか、登録し直してください。");
            LayoutSteps(0); return;
        }
        missingCredential = true;
        profile.Set("expired", "1"); profile.Set("credentialReason", "");
        SetStatus("このPCに資格情報がありません。Web の「端末」でコードを発行し、登録し直してください。");
        LayoutSteps(0);
    }

    internal Task GenerationTick() => Act(async () =>
        {
            if (!currentJob.IsCompleted || profile == null || profile.Get("device") == "" || profile.Get("expired") == "1" || profile.Get("generation") != "on") return;
            if (time.GetUtcNow() >= nextProbe) await ShowProviders();
            var writers = Writers; if (writers.Count == 0) return;
            generationStop?.Dispose(); generationStop = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
            currentJob = RunGeneration(profile.Origin, writers, generationStop.Token);
        }, background: true);
    async Task StopGeneration() { if (generationStop != null) await generationStop.CancelAsync(); await currentJob; }
    async Task RunGeneration(Uri address, IReadOnlyList<IReportWriter> writers, CancellationToken token)
    {
        try
        {
            using var worker = new DeviceProfile(folder, address, http, vault);
            var job = new ReportGeneration(worker, writers); await job.Poll(token);
            if (job.LastError != null) generationStatus.Text = GenerationMessage(job.LastError);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception e) when (e is not OutOfMemoryException) { generationStatus.Text = "生成を完了できません。接続と生成環境を確認してください。"; }
    }
    static string GenerationMessage(string code) => code switch
    {
        "notSignedIn" => "Claude Code または Codex にログインしてください。",
        "limitReached" => "生成ツールの利用上限に達しました。",
        "notInstalled" => "Claude Code または Codex をインストールしてください。",
        _ => "生成ツールの起動オプションと出力を確認してください。"
    };
    async Task ShowProviders()
    {
        nextProbe = time.GetUtcNow().AddMinutes(2);
        providers = await probe(stop.Token);
        cliState.Text = string.Join("\n", providers.Select(s => (s.Provider == "claude" ? Label("claude") : Label("codex")) + "　" + (!s.Installed ? "入っていません" : !s.SignedIn ? "ログインしてください" : s.Limitation == "" ? "使えます" : s.Limitation)));
    }
    void NetworkChanged(object? sender, System.Net.NetworkInformation.NetworkAvailabilityEventArgs e)
    { if (e.IsAvailable) Dispatcher.UIThread.Post(async () => { retry = default; await Tick(); }); }
    void Open(string address)
    {
        var next = new DeviceProfile(folder, DeviceProfile.ParseOrigin(address), http, vault);
        materialProfile?.Dispose(); materialProfile = null; materialReader = null; profile?.Dispose(); profile = next; retry = heartbeat = materialsDue = timeNotBefore = materialsNotBefore = default; timeState = profile.Get("timeState"); materialState = ""; generationStatus.Text = ""; lastSuccess = profile.Get("lastSync"); displayedPlaces = ""; edits.Clear(); collector = new(profile, FileIdentity.FromHandle); materials = new(profile, collector, FileIdentity.FromHandle);
        claude.IsChecked = profile.Get("claude") == "on"; codex.IsChecked = profile.Get("codex") == "on";
        generation.IsChecked = profile.Get("generation") == "on"; preference.SelectedIndex = profile.Get("provider") == "codex" ? 1 : 0; model.Text = profile.Get("model");
        since.Text = profile.Get("since") is { Length: > 0 } s ? s : DateTime.Today.ToString("yyyy-MM-01", System.Globalization.CultureInfo.InvariantCulture); Refresh();
    }
    public Task OpenWeb() => profile == null ? Task.CompletedTask : new WebLauncher(profile.Origin).OpenAsync(stop.Token).AsTask();
    Button Button(string title, Func<Task> action)
    {
        var b = new Button { Content = title }; if (title is "登録・再接続" or "収集設定を保存" or "選択を保存して完了" or "試しに作る") b.Classes.Add("accent"); b.Click += async (_, _) =>
        {
            bool changesPermission = title is "収集設定を保存" or "選択を保存して完了";
            if (changesPermission) { permissionChanges++; cycleStop?.Cancel(); materialStop?.Cancel(); }
            try { await Act(action); } finally { if (changesPermission) permissionChanges--; }
        }; return b;
    }
    async Task Act(Func<Task> action, bool background = false)
    {
        if (closing) return;
        if (background) { if (!await gate.WaitAsync(0)) return; }
        else { try { await gate.WaitAsync(stop.Token); } catch (OperationCanceledException) { return; } }
        try { await action(); }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            SetStatus(e is ReportError re ? (re.Code == "notSignedIn" ? "Claude Code または Codex にログインしてください。" : re.Code == "limitReached" ? "生成ツールの利用上限に達しました。" : "生成ツールの起動オプションまたは出力を確認してください。") : e is FormatException or ArgumentException ? "入力内容を確認してください。" :
                e is HttpRequestException h && h.StatusCode == System.Net.HttpStatusCode.Gone ? "登録コードが無効または" + Label("expired") + "です。" :
                e is HttpRequestException or OperationCanceledException ? Problem(e,profile?.Get("credentialReason")) :
                "処理できません。接続先・登録状態・保存先を確認してください。");
        }
        finally { gate.Release(); }
    }
    public Task Tick() => permissionChanges == 0 ? Act(()=>Cycle(), background: true) : Task.CompletedTask;
    void SetStatus(string text)
    {
        currentStatus = updates?.Label == "更新があります" ? text + "　更新があります" : text; topStatus.Text = currentStatus + (lastSuccess.Length > 0 ? "\n" + Label("lastContact") + "　" + lastSuccess : "");
        topStatus.IsVisible = text != "未登録"; Changed?.Invoke();
    }
    async Task Cycle(bool manual=false)
    {
        using var cycle = CancellationTokenSource.CreateLinkedTokenSource(stop.Token); cycleStop = cycle;
        try { await Sync(cycle.Token,manual); }
        catch (OperationCanceledException) when (cycle.IsCancellationRequested) { }
        finally { cycleStop = null; }
    }
    async Task Sync(CancellationToken token,bool manual)
    {
        if (updates != null && time.GetUtcNow() >= nextUpdateCheck)
        {
            nextUpdateCheck = time.GetUtcNow().AddHours(6);
            try { await updates.Check(token); } catch (HttpRequestException) { }
        }
        if (profile == null || profile.Get("device") == "") { SetStatus("未登録"); return; }
        if (missingCredential) return;
        SetStatus("同期中"); var now = time.GetUtcNow();
        if (now - lastTick > TimeSpan.FromSeconds(75) && retry != DateTimeOffset.MaxValue && profile.Get("reconcile") == "") retry = default; lastTick = now;
        long from = new DateTimeOffset(DateTime.ParseExact(profile.Get("since") is { Length: > 0 } s ? s : DateTime.Today.ToString("yyyy-MM-01", System.Globalization.CultureInfo.InvariantCulture),
            "yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.AssumeLocal)).ToUnixTimeSeconds();
        await Task.Run(() =>
        {
            foreach (var source in new[] { "claude", "codex" }) if (profile.Get(source) == "on")
                collector!.Collect(source, logRoot(source), from, now.ToUnixTimeSeconds(), token);
            collector!.Queue(from);
        }, token);
        Refresh();
        bool expiredByDate=DateTimeOffset.Parse(profile.Get("expiry"), System.Globalization.CultureInfo.InvariantCulture)<=now;
        bool invalid=expiredByDate || profile.Get("expired")=="1";
        if(invalid && !manual) {SetStatus(CredentialMessage(profile.Get("expired")=="1"?profile.Get("credentialReason"):"expired"));return;}
        long requests=profile.SuccessfulRequests;
        string summary = timeState;
        bool canSendTime = manual || now >= retry && now >= timeNotBefore;
        void RecordFailure(Exception error)
        {
            retry = RetryTime(error, now, ref failures);
            if (error is RetryLater) timeNotBefore = retry;
            summary = (profile.Get("reconcile") == "1" ? "受領位置の確認待ち。時間の送信を停止しています。 " : "") + Problem(error,profile.Get("credentialReason"));
            canSendTime = false;
        }
        if (canSendTime && !invalid && now >= timeNotBefore)
        {
            try { await profile.Send(token); }
            catch (Exception e) when (RetryableCycle(e, token)) { RecordFailure(e); }
        }
        if (!invalid) { StartMaterials(); await materialTask; }
        token.ThrowIfCancellationRequested();
        if (canSendTime && (manual || now >= heartbeat || profile.SuccessfulRequests != requests))
        {
            try
            {
                await profile.Status(Version, token);
                heartbeat = now.AddMinutes(5);
                summary = "接続済み　" + Label("pending") + " " + profile.Rows("SELECT COUNT(*) FROM pending")[0][0] + " 件";
                failures = 0;
            }
            catch (Exception e) when (RetryableCycle(e, token)) { RecordFailure(e); }
        }
        if(requests!=profile.SuccessfulRequests) {
            lastSuccess=time.GetLocalNow().ToString("yyyy-MM-dd HH:mm:ss",System.Globalization.CultureInfo.InvariantCulture);
            profile.Set("lastSync",lastSuccess);
        }
        timeState = summary;profile.Set("timeState",summary);
        var skipped = profile.Rows("SELECT COUNT(*) FROM material_rejected")[0][0];
        SetStatus(summary + (collector!.DeferredMessage.Length == 0 ? "" : "\n" + collector.DeferredMessage) + (materialState.Length == 0 || materialState == collector.DeferredMessage ? "" : "\n" + materialState) + (skipped == "0" ? "" : $"　送信できない素材 {skipped} 件"));
    }
    async Task StopMaterials()
    {
        if (materialStop != null) await materialStop.CancelAsync();
        await materialTask; materialProfile?.Dispose(); materialProfile = null; materialReader = null;
    }
    void StartMaterials()
    {
        if (closing || permissionChanges != 0 || profile == null || profile.Get("device") == "" || profile.Get("expired") == "1" || !materialTask.IsCompleted || (time.GetUtcNow() < materialsDue || time.GetUtcNow() < materialsNotBefore) || gate.CurrentCount == 0 && cycleStop == null) return;
        materialProfile ??= new DeviceProfile(folder, profile.Origin, http, vault);
        materialReader ??= new ReportMaterials(materialProfile, new ActivityCollector(materialProfile, FileIdentity.FromHandle), FileIdentity.FromHandle);
        materialStop?.Dispose(); materialStop = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
        materialTask = MaterialCycle(materialProfile, materialReader, materialStop.Token);
    }
    async Task MaterialCycle(DeviceProfile device, ReportMaterials reader, CancellationToken token)
    {
        var now = time.GetUtcNow();
        try
        {
            var since = DateOnly.TryParseExact(device.Get("since"), "yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None, out var d) ? d : new DateOnly(now.Year, now.Month, 1);
            long from = new DateTimeOffset(since.ToDateTime(TimeOnly.MinValue)).ToUnixTimeSeconds();
            await Task.Run(async () =>
            {
                foreach (var source in new[] { "claude", "codex" }) if (device.Get(source) == "on") await reader.Scan(source, logRoot(source), from, now.ToUnixTimeSeconds(), token);
                await reader.Commits(from, token);
            }, token);
            materialFailures = 0; materialsDue = now.AddSeconds(37); materialState = reader.DeferredMessage;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception e) when (e is not OutOfMemoryException) { materialsDue = RetryTime(e, now, ref materialFailures); if (e is RetryLater) materialsNotBefore = materialsDue; materialState = "素材：" + Problem(e,device.Get("credentialReason")); }
    }
    internal static bool RetryableCycle(Exception e, CancellationToken token) => !token.IsCancellationRequested && e is HttpRequestException or OperationCanceledException or InvalidDataException or ReceiptWait or System.Text.Json.JsonException;
    internal static DateTimeOffset RetryTime(Exception e, DateTimeOffset now, ref int failures) => e is HttpRequestException { StatusCode: { } status } && (int)status is 400 or 409 or 413 or 422 ? DateTimeOffset.MaxValue : e is ReceiptWait waiting ? waiting.After : e is RetryLater later ? later.After : now.AddSeconds(Math.Min(900, 30 * Math.Pow(2, Math.Min(failures++, 5))));
    internal static string Problem(Exception e,string? reason=null) => e switch
    {
        ReceiptWait wait when wait.After == DateTimeOffset.MaxValue => "受領位置が一致しません。接続先を確認して「今すぐ同期」を押してください。",
        ReceiptWait => "受領位置を再確認しました。再送を待っています。",
        HttpRequestException { StatusCode: System.Net.HttpStatusCode.UnprocessableEntity } => "要求の版が対応していません（422）。端末アプリを更新してください。",
        RetryLater => "利用上限です。指定の時間に再送します。",
        HttpRequestException { StatusCode: System.Net.HttpStatusCode.Unauthorized } => CredentialMessage(reason),
        HttpRequestException { StatusCode: { } s } when (int)s is 400 or 409 or 413 or 422 => $"サーバーが送信内容を拒否しました（{(int)s}）。設定とアプリの版を確認してください。",
        OperationCanceledException => "通信が時間切れです。自動で再送します。",
        InvalidDataException or System.Text.Json.JsonException => "サーバーの受領応答を確認してください。",
        _ => "接続できません。自動で再送します。"
    };
    void Refresh(string? revealKey = null)
    {
        if (profile == null) { SetStatus("未登録"); return; }

        var all = profile.Rows("SELECT k,label,enabled,(SELECT count(*) FROM seen WHERE place=k),COALESCE((SELECT MAX(t) FROM seen WHERE place=k),0),EXISTS(SELECT 1 FROM reviewed WHERE place=k),EXISTS(SELECT 1 FROM previous_permission WHERE place=k) AS previous FROM places ORDER BY previous DESC,label,k");
        void PreviewSelection() => Explain(selectionNotice,all.Any(r=>edits.TryGetValue(r[0],out var edit) && edit.Mode>=0?edit.Mode>0:r[2]!="0")?"":"このまま完了すると、時間と報告書の素材は送信されません。");
        PreviewSelection();
        Explain(noPlaces,all.Any(r=>r[2]!="0")?"":"送る場所がないため、時間と報告書の素材は送信されません。");
        undecided = all.Count(r => r[5] == "0" && r[2] == "0"); LayoutSteps(stage);
        var filtered = all.Where(r => r[1].Contains(appliedSearch, StringComparison.CurrentCultureIgnoreCase)).ToList();
        const int perPage = 8;
        if (revealKey != null) page = filtered.FindIndex(row => row[0] == revealKey) / perPage;
        page = Math.Clamp(page, 0, Math.Max(0, (filtered.Count - 1) / perPage));
        var rows = filtered.Skip(page * perPage).Take(perPage).ToList();
        var signature = System.Text.Json.JsonSerializer.Serialize(new { rows = rows.Select(r => new[] { r[0], r[1], r[2], r[5], r[6] }), page, total = filtered.Count, undecided });
        string Details(string[] r) => r[3] + " 件　最近の記録：" + (r[4] == "0" ? "なし" : DateTimeOffset.FromUnixTimeSeconds(long.Parse(r[4])).LocalDateTime.ToString("yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture));
        if (signature == displayedPlaces) { foreach (var row in rows) counts[row[0]].Text = Details(row); return; }
        displayedPlaces = signature; places.Children.Clear(); counts.Clear();labelErrors.Clear();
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
                ItemsSource = new[] { Label("off"), Label("time"), Label("materials") },
                SelectedIndex = edited ? draft.Mode : row[2] == "0" && row[5] == "0" ? -1 : int.Parse(row[2]),
                PlaceholderText = "選んでください"
            };
            void Change() { edits[key] = (label.Text ?? "", allowed.SelectedIndex); PreviewSelection(); }
            label.TextChanged += (_, _) => { if (label.Text != row[1] || edits.ContainsKey(key)) Change(); }; allowed.SelectionChanged += (_, _) => Change();
            var grid = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto"), ColumnSpacing = 10 };
            grid.Children.Add(label); Grid.SetColumn(allowed, 1); grid.Children.Add(allowed);
            if(row[6]=="1") places.Children.Add(new TextBlock {Text="前回は許可していました。選び直してください。",TextWrapping=Avalonia.Media.TextWrapping.Wrap});
            places.Children.Add(grid);places.Children.Add(labelErrors[key]=Feedback());
            places.Children.Add(counts[key] = new TextBlock
            {
                Text = Details(row),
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
        closing = true; timer.Stop(); materialTimer.Stop(); generationTimer.Stop(); System.Net.NetworkInformation.NetworkChange.NetworkAvailabilityChanged -= NetworkChanged;
        await stop.CancelAsync(); await StopMaterials(); materialStop?.Dispose(); await StopGeneration(); generationStop?.Dispose(); await gate.WaitAsync(); profile?.Dispose(); http.Dispose(); Close();
    }
}
