using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ProjectManagement.Agent.Platform;
using ProjectManagement.Agent.Sync;
using ProjectManagement.Agent.Desktop;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.VisualTree;

namespace DesktopChecks;

internal static partial class Program
{
    // An opt-in local diagnostic. It emits only counts and does not open a database or network connection.
    static void CountCodexMaterials()
    {
        int sessions = 0, requests = 0, replies = 0, withRequests = 0, withReplies = 0, onlyFilteredRequests = 0, withoutUserRows = 0;
        foreach (var path in Directory.EnumerateFiles(ActivityCollector.Root("codex"), "rollout-*.jsonl", SearchOption.AllDirectories))
        {
            var ids = new HashSet<string>(); int users = 0, agents = 0, userRows = 0; bool automatic = false;
            using var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var reader = new StreamReader(input);
            while (reader.ReadLine() is { } line)
            {
                try
                {
                    using var doc = JsonDocument.Parse(line); var e = doc.RootElement;
                    if (e.ValueKind != JsonValueKind.Object) continue;
                    if (e.TryGetProperty("type", out var type) && type.GetString() == "session_meta" && e.TryGetProperty("payload", out var p) && p.TryGetProperty("source", out var source) &&
                        (source.ValueKind == JsonValueKind.Object || source.ValueKind == JsonValueKind.String && source.GetString() == "subagent")) { automatic = true; break; }
                    if (e.TryGetProperty("payload", out var msg) && msg.ValueKind == JsonValueKind.Object && msg.TryGetProperty("type", out var kind) && (kind.GetString() == "user_message" || (kind.GetString() == "item_completed" && msg.TryGetProperty("item", out var entry) && entry.TryGetProperty("type", out var tag) && tag.GetString() == "UserMessage"))) userRows++;
                    if (ReportMaterials.Extract("codex", e) is { } item && ids.Add(item.Id)) { if (item.Kind == "request") users++; else agents++; }
                }
                catch (JsonException) { }
            }
            if (automatic) continue;
            sessions++; requests += users; replies += agents; if (users > 0) withRequests++; else if (userRows > 0) onlyFilteredRequests++; else withoutUserRows++; if (agents > 0) withReplies++;
        }
        Console.WriteLine($"sessions={sessions} requests={requests} replies={replies} sessionsWithRequests={withRequests} sessionsWithReplies={withReplies} onlyFilteredRequests={onlyFilteredRequests} withoutUserRows={withoutUserRows}");
    }
    sealed class ReviewHub(Func<string, JsonElement, HttpResponseMessage> handle) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            using var json = JsonDocument.Parse(await request.Content!.ReadAsStreamAsync(token));
            return handle(request.RequestUri!.AbsolutePath, json.RootElement);
        }
    }
    static HttpResponseMessage Reply(object body) => new(HttpStatusCode.OK) { Content = JsonContent.Create(body) };
    static string Event(long time, string type, object payload) => JsonSerializer.Serialize(new { timestamp = DateTimeOffset.FromUnixTimeSeconds(time), type, payload });
    static object Item(string type, string id, params string[] texts) => new { type = "item_completed", item = new { type, id, phase = "final_answer", content = texts.Select(text => new { type = type == "UserMessage" ? "text" : "Text", text }) } };
    static async Task ReviewInputs()
    {
        const System.Reflection.BindingFlags flags = System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic;
        foreach (var assembly in new[]{typeof(ReportRedactor).Assembly, typeof(DeviceWindow).Assembly})
            foreach (var field in assembly.GetTypes().SelectMany(t => t.GetFields(flags)).Where(f => f.FieldType == typeof(System.Text.RegularExpressions.Regex)))
                Check(((System.Text.RegularExpressions.Regex)field.GetValue(null)!).Options.HasFlag(System.Text.RegularExpressions.RegexOptions.NonBacktracking), field.Name+" must use nonbacktracking");
        foreach (var example in Example("report-redaction").AsArray())
            Check(ReportRedactor.Inline((string)example!["input"]!, "作業場所") == (string)example["expected"]!, "Device redaction matches shared examples");
        var directory = Directory.CreateTempSubdirectory("agent-input-review-");
        var previous = CultureInfo.CurrentCulture;
        try
        {
            var culture = new CultureInfo("ja-JP"); culture.DateTimeFormat.Calendar = new JapaneseCalendar(); CultureInfo.CurrentCulture = culture;
            var delivered = new List<string>(); var hub = new ReviewHub((_, r) =>
            {
                var items = r.GetProperty("items").EnumerateArray().ToArray();
                if (items.Any(i => i.GetProperty("text").GetString() == "rejected example")) return new(HttpStatusCode.BadRequest);
                foreach (var entry in items)
                {
                    Check(entry.GetProperty("at").GetString()!.StartsWith("1970-01-01"), "Invariant timestamp");
                    delivered.Add(entry.GetProperty("text").GetString()!);
                }
                return Reply(new { protocolVersion = 2, deviceId = "demo", accepted = items.Select(i => i.GetProperty("materialId").GetString()).ToArray() });
            });
            using var http = new HttpClient(hub); var vault = new FakePlatform(); await vault.SaveAsync("fixture", "example", default);
            using var p = new DeviceProfile(directory.FullName, new Uri("https://example.test"), http, vault);
            p.Set("device", "demo"); p.Set("vault", "fixture");
            var left = directory.CreateSubdirectory("left").FullName; var right = directory.CreateSubdirectory("right").FullName; bool offline = true;
            var c = new ActivityCollector(p, FileIdentity.FromHandle, cwd => cwd == left && offline ? null : Path.GetFileName(cwd));
            var path = Path.Combine(directory.FullName, "rollout-test.jsonl");
            File.WriteAllLines(path, [
                Event(1,"session_meta",new{id="example",cwd=left}),
                Event(2,"event_msg",Item("UserMessage","a","<environment_context>automatic","<div> を直す")),
                Event(2,"event_msg",new{type="user_message",message_id="legacy",message="<div> を直す"}),
                Event(3,"turn_context",new{cwd=right}),
                Event(4,"event_msg",Item("UserMessage","b","<environment_context>automatic")),
                Event(4,"event_msg",Item("UserMessage","audit","The following is an approval review of an agent action.","automatic example")),
                Event(5,"event_msg",Item("AgentMessage","c","Report completed")),
                Event(6,"event_msg",Item("UserMessage","d","rejected example")),
                Event(20,"event_msg",Item("UserMessage","e","Later request"))]);
            c.Collect("codex", directory.FullName, 0, 10, default);
            Check(p.Rows("SELECT label FROM places").Single()[0] == "right", "Other places make progress during Git failure");
            Check(c.DeferredMessage.Contains("Git") && c.DeferredMessage.Contains("safe.directory"), "Deferred workspace explains the repair");
            offline = false; c.Collect("codex", directory.FullName, 0, 10, default);
            Check(c.DeferredMessage == "", "Recovered workspace clears the explanation");
            Check(p.Rows("SELECT 1 FROM seen WHERE t=2").Count > 0, "Deferred time recovered");
            p.Run("UPDATE places SET enabled=2"); var m = new ReportMaterials(p, c, FileIdentity.FromHandle);
            offline = true; await m.Scan("codex", directory.FullName, 0, 10, default);
            offline = false; await m.Scan("codex", directory.FullName, 0, 10, default); await m.Scan("codex", directory.FullName, 0, 30, default);
            Check(delivered.Order().SequenceEqual(new[] { "<div> を直す", "Later request", "Report completed" }.Order()), "Both Codex formats, distinct turns, deferred material and future timestamp");
            Check(p.Rows("SELECT count(*) FROM material_rejected")[0][0] == "1", "Only one rejected item skipped");
            JsonElement Claude(object content) => JsonSerializer.SerializeToElement(new { type = "user", uuid = "example", message = new { role = "user", content } });
            Check(ReportMaterials.Extract("claude", Claude("[Request interrupted by user]")) == null, "Interrupted request excluded");
            Check(ReportMaterials.Extract("claude", Claude(new object[] { new { type = "image" }, new { type = "text", text = "<div> を直す" } }))?.Text == "<div> を直す", "Image captions and markup preserved");
        }
        finally { CultureInfo.CurrentCulture = previous; directory.Delete(true); }
    }
    static async Task ReviewReceipts()
    {
        foreach (var accepted in new[] { 0, 1, 2 })
        {
            var directory = Directory.CreateTempSubdirectory("agent-receipt-review-");
            try
            {
                bool lost = true, unavailable = true, conflict = true; int posts = 0, status = 0; string previous = "";
                using var http = new HttpClient(new ReviewHub((path, r) =>
                {
                    if (path.EndsWith("status")) { status++; if (unavailable) throw new HttpRequestException(); return Reply(new { protocolVersion = 2, receivedThrough = accepted == 2 && conflict ? 0 : accepted }); }
                    posts++; var events = r.GetProperty("events");
                    if (lost) { lost = false; previous = events[1].GetProperty("eventId").GetString()!; throw new HttpRequestException(); }
                    var next = events.EnumerateArray().Single();
                    Check(next.GetProperty("workspace").GetString() == "B" && next.GetProperty("position").GetInt32() == (accepted == 2 ? 1 : accepted + 1) && next.GetProperty("eventId").GetString() != previous, "Revoked place excluded and suffix renumbered");
                    if (conflict) { conflict = false; return new(HttpStatusCode.Conflict) { Content = JsonContent.Create(new { protocolVersion = 2, code = "eventConflict" }) }; }
                    return Reply(new { protocolVersion = 2, deviceId = "demo", receivedThrough = accepted + 1 });
                }));
                var vault = new FakePlatform(); await vault.SaveAsync("fixture", "example", default);
                using var p = new DeviceProfile(directory.FullName, new Uri("https://example.test"), http, vault);
                foreach (var (k, v) in new[] { ("device", "demo"), ("vault", "fixture"), ("confirmed", "0"), ("highest", "0"), ("claude", "on"), ("codex", "on") }) p.Set(k, v);
                foreach (var (name, src) in new[] { ("A", "claude"), ("B", "codex") }) { p.Run("INSERT INTO places VALUES($p0,$p0,1)", name); p.Run("INSERT INTO spans VALUES($p0,$p1,10,11)", src, name); }
                var collector = new ActivityCollector(p, FileIdentity.FromHandle); collector.Queue(0);
                try { await p.Send(default); } catch (HttpRequestException) { }
                if (accepted != 1) p.Run("UPDATE places SET enabled=0 WHERE k='A'"); else p.Set("claude", "off");
                p.RebuildUnsent(); try { await p.Send(default); } catch (HttpRequestException) { }
                Check(posts == 1 && status == 1, "No event sent before successful reconciliation");
                unavailable = false; try { await p.Send(default); } catch (ReceiptWait) { }
                try { await p.Send(default); } catch (ReceiptWait) { }
                Check(posts == 2 && status == 3, "Conflicting event reconciled and throttled"); p.Set("recoverAfter", "0");
                await p.Send(default); Check(p.Rows("SELECT 1 FROM pending").Count == 0, "Remaining authorized time sent");
            }
            finally { directory.Delete(true); }
        }
    }

    sealed class DelayedWriter(Task ready) : IReportWriter
    {
        public string Provider => "example";
        public async Task<string> Write(string prompt, int max, CancellationToken token) { await ready.WaitAsync(token); return "example report"; }
    }
    static void ReviewPolicies()
    {
        Check(!ActivityCollector.SafeLabel("key SECRET_KEY=example-data").Contains("example-data") && ActivityCollector.SafeLabel("場所 /unknown/absolute") == "作業場所", "Workspace names protect secrets and absolute paths");
        var now = DateTimeOffset.UtcNow; int failures = 0;
        Check(DeviceWindow.RetryTime(new RetryLater(now.AddMinutes(8)), now, ref failures) == now.AddMinutes(8), "Retry-After honored");
        Check(DeviceWindow.RetryTime(new TaskCanceledException(), now, ref failures) == now.AddSeconds(30), "Timeout uses backoff");
        foreach (var status in new[] { 400, 409, 413, 422 })
        {
            var error = new HttpRequestException("", null, (HttpStatusCode)status);
            Check(DeviceWindow.RetryTime(error, now, ref failures) == DateTimeOffset.MaxValue && DeviceWindow.Problem(error).Contains(status.ToString()), "Invalid batches need a settings change");
        }
        Check(!DesktopUpdates.SparkleConfigured("https://example.test", null) && DesktopUpdates.SparkleConfigured("https://example.test", Convert.ToBase64String(new byte[32])) && DesktopUpdates.NoUpdateSelector == "updaterDidNotFindUpdate:error:", "Sparkle requires feed and signing key and selects the no-update callback");
        var bin = Path.GetFullPath(Path.Combine("example", "bin")); var options = ReportCommand.Start(Path.Combine(bin, "example"), []);
        Check(options.Environment["PATH"]!.Split(Path.PathSeparator).Contains(bin) && ReportCli.Directories().All(dir => options.Environment["PATH"]!.Split(Path.PathSeparator).Contains(dir)), "Child PATH includes executable and discovered directories");
    }
    static async Task LeaseRecovery()
    {
        var temp = Directory.CreateTempSubdirectory("agent-lease-review-");
        try
        {
            int beats = 0, outputs = 0;
            var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            using var http = new HttpClient(new ReviewHub((path, r) =>
            {
                if (path.EndsWith("claim")) return Reply(new { protocolVersion = 2, provider = "example", jobId = "sample", lease = "sample", prompt = "example", maxOutputChars = 100 });
                if (path.EndsWith("heartbeat"))
                {
                    if (++beats == 1) return new(HttpStatusCode.ServiceUnavailable);
                    if (beats == 2) throw new TaskCanceledException();
                    ready.TrySetResult(); return new(HttpStatusCode.NoContent);
                }
                Check(r.GetProperty("text").GetString() == "example report", "Same completed report retried");
                if (++outputs == 1) throw new TaskCanceledException(); return new(HttpStatusCode.NoContent);
            }));
            var vault = new FakePlatform(); await vault.SaveAsync("fixture", "example", default);
            using var p = new DeviceProfile(temp.FullName, new Uri("https://example.test"), http, vault);
            p.Set("device", "demo"); p.Set("vault", "fixture"); p.Set("generation", "on");
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            await new ReportGeneration(p, [new DelayedWriter(ready.Task)], heartbeatInterval: TimeSpan.FromMilliseconds(20)).Poll(timeout.Token);
            Check(beats >= 3 && outputs == 2, "Transient heartbeat and result failures recover within lease");
        }
        finally { temp.Delete(true); }
    }
    // On Unix a pipe is a file below TMPDIR, which these tests change for the child. A full path names the same pipe for
    // both, and is short enough for a socket.
    static string TestChannel()
    {
        var name = "agent-test-" + Guid.NewGuid().ToString("N")[..12];
        return OperatingSystem.IsWindows() ? name : "/tmp/" + name;
    }
    static async Task StopOrphan(string exe, string[] prefix)
    {
        var channel = TestChannel();
        using var pipe = new System.IO.Pipes.NamedPipeServerStream(channel, System.IO.Pipes.PipeDirection.In, 1, System.IO.Pipes.PipeTransmissionMode.Byte, System.IO.Pipes.PipeOptions.Asynchronous | System.IO.Pipes.PipeOptions.CurrentUserOnly);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var info = new System.Diagnostics.ProcessStartInfo(exe) { CreateNoWindow = true, UseShellExecute = false };
        var temp = Directory.CreateTempSubdirectory("agent-orphan-review-");
        info.Environment["TEMP"] = info.Environment["TMP"] = info.Environment["TMPDIR"] = temp.FullName;
        foreach (var arg in prefix.Concat(["--writer-parent", channel])) info.ArgumentList.Add(arg);
        using var parent = System.Diagnostics.Process.Start(info)!;
        try
        {
            await pipe.WaitForConnectionAsync(timeout.Token); var bytes = new byte[4]; await pipe.ReadExactlyAsync(bytes, timeout.Token);
            using var descendant = System.Diagnostics.Process.GetProcessById(BitConverter.ToInt32(bytes));
            parent.Kill(false); await parent.WaitForExitAsync(timeout.Token);
            Check(descendant.WaitForExit(4000), "Unexpected parent exit terminates the CLI tree");
        }
        finally { if (!parent.HasExited) parent.Kill(true); temp.Delete(true); }
    }
    sealed class TestClock : TimeProvider
    {
        public DateTimeOffset Now = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => Now;
    }
    sealed class SetupTransport : HttpMessageHandler
    {
        public bool Block, Cancelled, BlockMaterials, MaterialsCancelled; public int MaterialRequests;
        public long ReportedPending = -1;
        long receivedThrough;
        int call;
        public int LastEvent, LastMaterials, LastStatus;
        public int StatusRequests, EventRequests, Claims, Registrations;
        public bool Revoked, Offline;
        public JsonElement? Refusal;
        public string? AppVersion;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken token)
        {
            if (req.RequestUri!.Host == "other.example.test") return new(HttpStatusCode.Gone);
            if(req.RequestUri.AbsolutePath.EndsWith("registrations")) {
                Revoked=false;receivedThrough=0;Registrations++;
                return Reply(new {protocolVersion=2,deviceId="example-"+Registrations,receivedThrough=0,expiresAt="2035-01-01T00:00:00Z"});
            }
            if (req.RequestUri.AbsolutePath.EndsWith("claim")) { Claims++; return new(HttpStatusCode.NoContent); }
            if (req.RequestUri.AbsolutePath.EndsWith("status")) { LastStatus=Interlocked.Increment(ref call);StatusRequests++;var status=await req.Content!.ReadFromJsonAsync<JsonElement>(token);
                ReportedPending=status.GetProperty("pending").GetInt64();AppVersion=status.GetProperty("appVersion").GetString();
                if(Offline)throw new HttpRequestException();
                if(Refusal is { } refusal)return new(HttpStatusCode.Unauthorized){Content=JsonContent.Create(refusal)};
                if(Revoked)return new(HttpStatusCode.Unauthorized){Content=JsonContent.Create(new {protocolVersion=2,code="credentialExpired",reason="revoked"})};
                return Reply(new { protocolVersion = 2, receivedThrough }); }
            if (req.RequestUri.AbsolutePath.EndsWith("materials"))
            {
                LastMaterials=Interlocked.Increment(ref call);MaterialRequests++;
                if (BlockMaterials) { try { await Task.Delay(Timeout.Infinite, token); } finally { MaterialsCancelled = true; } }
                var batch=await req.Content!.ReadFromJsonAsync<JsonElement>(token);
                return Reply(new {protocolVersion=2,deviceId=batch.GetProperty("deviceId").GetString(),accepted=batch.GetProperty("items").EnumerateArray().Select(item=>item.GetProperty("materialId").GetString()).ToArray()});
            }
            LastEvent=Interlocked.Increment(ref call);EventRequests++;
            if (Block) { try { await Task.Delay(Timeout.Infinite, token); } finally { Cancelled = true; } }
            receivedThrough=(await req.Content!.ReadFromJsonAsync<JsonElement>(token)).GetProperty("events").EnumerateArray().Last().GetProperty("position").GetInt64();
            return Reply(new { protocolVersion = 2, deviceId = Registrations>0?"example-"+Registrations:"demo", receivedThrough });
        }
    }
    static async Task RefusalGuidance()
    {
        using var examples=JsonDocument.Parse(File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory,"protocol","refused-credential.json")));
        var root=examples.RootElement;
        var cases=root.GetProperty("cases").EnumerateArray().Select(c=>c.GetProperty("response"))
            .Concat(root.GetProperty("invalidResponses").EnumerateArray());
        foreach(var response in cases) {
            var dir=Directory.CreateTempSubdirectory("device-refusal-");
            var handler=new SetupTransport {Refusal=response};var platform=new FakePlatform();
            var origin=new Uri("https://example.test");
            try {
                File.WriteAllText(Path.Combine(dir.FullName,"origin"),origin.AbsoluteUri);
                using(var http=new HttpClient(handler))
                using(var p=new DeviceProfile(dir.FullName,origin,http,platform)) {
                    p.Set("device","example");p.Set("vault","fixture");p.Set("expiry","2035-01-01T00:00:00Z");
                    await platform.SaveAsync("fixture","example",default);
                    p.Run("INSERT INTO pending VALUES(1,'event',1,2,'Example','place','claude')");
                    try {await p.Status(DeviceProfile.Version,default);throw new Exception("Expected refusal");}
                    catch(HttpRequestException e) when(e.StatusCode==HttpStatusCode.Unauthorized) {}
                    Check(p.Get("expired")=="1" && p.Rows("SELECT 1 FROM pending").Count==1,"Refusal keeps the unsent queue");
                }
                var window=new DeviceWindow(dir.FullName,platform,credentials:platform);
                string? reason=response.TryGetProperty("reason",out var value) && value.ValueKind==JsonValueKind.String?value.GetString():null;
                try {Check(window.Status.Contains(reason switch {"revoked"=>"Web で取り消されました","expired"=>"期限が切れました",_=>"一覧があれば"}),"Persisted refusal directs the owner after restart");}
                finally {await window.Finish();}
            }finally{dir.Delete(true);}
        }
    }
    static async Task RegistrationWalk()
    {
        var dir=Directory.CreateTempSubdirectory("device-walk-");
        var handler=new SetupTransport();var platform=new FakePlatform();var clock=new TestClock();
        var logs=dir.CreateSubdirectory("logs");
        var work=dir.CreateSubdirectory("example-work");
        File.WriteAllText(Path.Combine(logs.FullName,"example.jsonl"),JsonSerializer.Serialize(new {type="user",cwd=work.FullName,
            timestamp=clock.Now.AddMinutes(-1),sessionId="example-session",uuid="example",message=new {role="user",content="Example request"}})+"\n");
        var window=new DeviceWindow(dir.FullName,platform,_=>Task.FromResult(Array.Empty<CliState>()),handler,platform,clock,_=>logs.FullName);
        try {
            window.Show();
            IEnumerable<T> Views<T>() where T:Control=>window.GetVisualDescendants().OfType<T>().Where(t=>t.IsEffectivelyVisible);
            void Click(string text)=>Views<Button>().Single(b=>Equals(b.Content,text)).RaiseEvent(new RoutedEventArgs(Avalonia.Controls.Button.ClickEvent));
            bool Message(string text)=>Views<TextBlock>().Any(t=>t.Text?.Contains(text)==true);
            void SetCode(string code)=>Views<TextBox>().Single(t=>t.Watermark=="登録コード").Text=code;
            Views<TextBox>().Single(t=>t.Watermark=="https://…").Text="http://example.test";
            Click("登録・再接続");await Until(()=>Message("パスやクエリ"));
            Views<TextBox>().Single(t=>t.Watermark=="https://…").Text="https://example.test";
            Click("登録・再接続");await Until(()=>Message("20文字"));
            SetCode("123456789ABCDEFGHJKM");Click("登録・再接続");await Until(()=>Views<CheckBox>().Any(c=>Equals(c.Content,"Claude Code")));
            Click("収集設定を保存");await Until(()=>Message("1つ以上"));
            Views<CheckBox>().Single(c=>Equals(c.Content,"Claude Code")).IsChecked=true;
            Views<TextBox>().Single(t=>t.Watermark=="YYYY-MM-DD").Text="2020-01-01";
            Click("収集設定を保存");await Until(()=>Views<TextBox>().Any(t=>t.Text=="example-work"));
            var scope=Views<ComboBox>().Single();
            Check(scope.Items.Cast<string>().SequenceEqual(new[]{"送らない","時間だけ","時間と報告書の素材"}),"All scope choices explain their content");
            var search=Views<TextBox>().Single(t=>t.Watermark=="作業場所を検索");
            Views<TextBox>().Single(t=>t.Text=="example-work").Text="C:/example/path";
            search.Text="missing";await Until(()=>!Views<TextBox>().Any(t=>t.Text=="C:/example/path"));
            Click("選択を保存して完了");await Until(()=>search.Text=="" && Message("作業場所名はパス"));
            await Task.Yield();Check(Message("作業場所名はパス"),"Validation survives search redraw");
            Views<TextBox>().Single(t=>t.Text=="C:/example/path").Text="example-work";
            Views<ComboBox>().Single().SelectedIndex=2;Click("選択を保存して完了");await Until(()=>Views<Button>().Any(b=>Equals(b.Content,"今すぐ同期")));
            Click("今すぐ同期");await Until(()=>handler.EventRequests>0 && window.Status.Contains("接続済み"));
            Check(handler.LastEvent>0 && handler.LastMaterials>handler.LastEvent && handler.LastStatus>handler.LastMaterials && handler.ReportedPending==0, "Manual sync sends events, materials, then the post-send queue size");
            var status=handler.StatusRequests;
            clock.Now=clock.Now.AddSeconds(1);handler.Offline=true;Click("今すぐ同期");await Until(()=>handler.StatusRequests>status && Message("接続できません"));
            handler.Offline=false;handler.Revoked=true;Click("今すぐ同期");await Until(()=>Message("Web で取り消されました"));
            Views<Button>().First(b=>Equals(b.Content,"変更")).RaiseEvent(new RoutedEventArgs(Avalonia.Controls.Button.ClickEvent));
            SetCode("223456789ABCDEFGHJKM");Click("登録・再接続");await Until(()=>handler.Registrations==2 && Views<Button>().Any(b=>Equals(b.Content,"収集設定を保存")));
            Click("収集設定を保存");await Until(()=>Message("前回は許可") && Message("まだ選んでいない場所 1 件"));
            Check(Views<ComboBox>().Single().SelectedIndex==-1,"New registration requires a new workspace choice");
            var events=handler.EventRequests;
            Views<TextBox>().Single(t=>t.Text=="example-work").Text="renamed";
            Click("選択を保存して完了");await Until(()=>Message("送る場所がない"));
            Click("今すぐ同期");await Until(()=>window.Status.Contains("接続済み"));
            Check(events==handler.EventRequests && handler.AppVersion==DeviceProfile.Version,"No send after replacement until consent; real version sent");
        } finally {await window.Finish();dir.Delete(true);}
    }
    static async Task ReinstallWalk()
    {
        foreach (bool hasProfile in new[] { false, true })
        {
            var root = Directory.CreateTempSubdirectory("agent-reinstall-");
            var os = new FakePlatform(); var server = new SetupTransport(); int removals = 0;
            var origin = new Uri("https://example.test");
            if (hasProfile)
            {
                File.WriteAllText(Path.Combine(root.FullName, "origin"), origin.AbsoluteUri);
                using var client = new HttpClient();
                using var old = new DeviceProfile(root.FullName, origin, client, os);
                old.Set("device", "missing-key"); old.Set("vault", "missing-account"); old.Set("placesReviewed", "1");
            }
            else await os.SaveAsync("orphan", "example", default);
            var window = new DeviceWindow(root.FullName, os, _ => Task.FromResult(Array.Empty<CliState>()),
                server, os, removeLocal: () => { removals++; return Task.CompletedTask; });
            try
            {
                await window.CheckStoredRegistration(); window.Show();
                IEnumerable<T> Visible<T>() where T : Control => window.GetVisualDescendants().OfType<T>().Where(c => c.IsEffectivelyVisible);
                void Click(string label) => Visible<Button>().Single(b => Equals(b.Content, label)).RaiseEvent(new RoutedEventArgs(Avalonia.Controls.Button.ClickEvent));
                Visible<TextBox>().Single(t => t.Watermark == "https://…").Text = origin.AbsoluteUri;
                Visible<TextBox>().Single(t => t.Watermark == "登録コード").Text = "123456789ABCDEFGHJKM";
                Click("登録・再接続"); await Until(() => server.Registrations == 1 && Visible<CheckBox>().Any());
                Click("この端末の登録と記録を消す"); Click("キャンセル");
                Check(removals == 0, "Cancel keeps the registration");
                Click("この端末の登録と記録を消す");
                Check(Visible<TextBlock>().Any(t => t.Text?.Contains("Web の「端末」") == true), "Local erase explains server revocation");
                Click("消して終了"); Check(removals == 1, "Explicit confirmation removes the local registration");
            }
            finally { await window.Finish(); root.Delete(true); }
        }
    }
    static async Task ReviewSetup()
    {
        var temp = Directory.CreateTempSubdirectory("agent-settings-review-");
        var origin = new Uri("https://example.test"); var clock = new TestClock(); var http = new SetupTransport(); var platform = new FakePlatform(); int probes = 0;
        try
        {
            File.WriteAllText(Path.Combine(temp.FullName, "origin"), origin.AbsoluteUri);
            await platform.SaveAsync("fixture", "example", default);
            using var client = new HttpClient(); using var p = new DeviceProfile(temp.FullName, origin, client, platform);
            foreach (var (k, v) in new[] { ("device", "demo"), ("vault", "fixture"), ("since", "2026-01-01"), ("expiry", "2035-01-01T00:00:00Z"), ("placesReviewed", "1"), ("generation", "on"), ("confirmed", "0"), ("highest", "1"), ("fixture", "on") }) p.Set(k, v);
            p.Run("INSERT INTO places VALUES('known','Example',1),('new','New',0)");
            var window = new DeviceWindow(temp.FullName, platform, _ => Task.FromResult(new[] { new CliState("codex", true, ++probes > 2, "") }), http, platform, clock, _ => Path.Combine(temp.FullName, "logs"));
            try
            {
                window.Show(); await Until(() => probes == 1);
                IEnumerable<T> Views<T>() where T : Control => window.GetVisualDescendants().OfType<T>();
                void Click(Button button) => button.RaiseEvent(new RoutedEventArgs(Avalonia.Controls.Button.ClickEvent));
                Button Action(string title) => Views<Button>().Single(b => b.Content?.ToString() == title);
                Check(window.Title == "案件管理" && Views<TextBlock>().Any(t => t.IsEffectivelyVisible && t.Text!.Contains("まだ選んでいない場所 1 件")), "Product name and collapsed unreviewed count");
                Click(Action("試しに作る")); await Until(() => probes >= 2);
                await Until(() => Views<TextBlock>().Any(t => t.Text?.Contains("Claude Code と Codex を利用できません") == true));
                await window.Tick();
                Check(Views<TextBlock>().Any(t => t.Text?.Contains("Claude Code と Codex を利用できません") == true), "Preview feedback survives sync");
                clock.Now = clock.Now.AddMinutes(3); await window.GenerationTick(); await Until(() => http.Claims > 0);
                Check(probes >= 3, "Background generation refreshes provider discovery");
                Click(Views<Button>().First(b => b.IsEffectivelyVisible && b.Content?.ToString() == "変更"));
                var fields = Views<TextBox>().Where(t => t.IsEffectivelyVisible).ToArray(); fields[0].Text = "https://other.example.test"; fields[2].Text = "123456789ABCDEFGHJKM";
                Click(Action("登録・再接続")); await Until(() => Views<TextBlock>().Any(t=>t.IsEffectivelyVisible && t.Text?.Contains("登録コードが無効")==true));
                clock.Now = clock.Now.AddMinutes(6); await window.Tick();
                Check(http.StatusRequests >= 2 && File.ReadAllText(Path.Combine(temp.FullName, "origin")) == origin.AbsoluteUri, "Failed switch keeps original synchronization alive");
                var change = Views<Button>().Where(b => b.Content?.ToString() == "変更").ToArray(); Click(change[2]);
                var field = Views<TextBox>().Single(t => t.Text == "Example"); field.Focus();
                p.Run("INSERT INTO seen VALUES('seen','fixture','known',100)");
                await window.Tick(); Check(field.IsFocused && Views<TextBox>().Contains(field), "New observations preserve active row");

                var logs = temp.CreateSubdirectory("logs").FullName;
                var workspace = temp.CreateSubdirectory("sample").FullName;
                var instant = clock.Now.AddSeconds(-10);
                File.WriteAllText(Path.Combine(logs, "sample.jsonl"), JsonSerializer.Serialize(new { type = "user", cwd = workspace, uuid = "sample", sessionId = "sample", timestamp = instant, message = new { role = "user", content = "sample note" } }) + "\n");
                var workspaceId = DeviceProfile.Hash("folder:" + workspace);
                p.Run("INSERT INTO places VALUES($p0,'sample',2)", workspaceId); p.Set("claude", "on");
                p.Run("INSERT INTO pending VALUES(20,'event',10,11,'Example','known','fixture')"); p.Set("highest", "20");
                clock.Now = clock.Now.AddMinutes(7); http.BlockMaterials = true;
                var delivered = http.StatusRequests;
                var sentBefore = http.EventRequests;
                var active = window.Tick(); await Until(() => http.MaterialRequests > 0);
                Check(http.EventRequests > sentBefore && http.StatusRequests == delivered, "Automatic sync sends events before materials and waits to report status");
                p.Set("placesReviewed", ""); Click(Action("選択を保存して完了")); await active; await Until(() => http.MaterialsCancelled && p.Get("placesReviewed") == "1");
                http.BlockMaterials = false; await window.Tick();
                Check(http.StatusRequests > delivered && http.ReportedPending == 0, "Automatic status reports the post-send queue");
                p.Run("INSERT INTO pending VALUES(21,'event2',11,12,'Example','known','fixture')"); p.Set("highest", "21");
                p.Set("placesReviewed", ""); http.Block = true; sentBefore = http.EventRequests; active = window.Tick(); await Until(() => http.EventRequests > sentBefore);
                Click(Action("選択を保存して完了")); await active; await Until(() => http.Cancelled && p.Get("placesReviewed") == "1");
            }
            finally { await window.Finish(); }
        }
        finally { temp.Delete(true); }
    }
}
