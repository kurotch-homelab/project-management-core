using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ProjectManagement.Agent.Platform;
using ProjectManagement.Agent.Sync;

namespace DesktopChecks;

internal static partial class Program
{
    static async Task FirstSetupReceipts(int seed)
    {
        var folder = Directory.CreateTempSubdirectory("example-receipts-");
        try
        {
            var random = new Random(seed);
            var accepted = new Dictionary<int, (string Id, string Place, string Start, string End)>();
            var delayed = new List<JsonElement>();
            bool Accept(JsonElement body)
            {
                var rows = body.GetProperty("events").EnumerateArray().Select(e => (
                    Position: e.GetProperty("position").GetInt32(), Value: (e.GetProperty("eventId").GetString()!,
                    e.GetProperty("workspace").GetString()!, e.GetProperty("start").GetString()!, e.GetProperty("end").GetString()!))).ToArray();
                if (rows.Any(r => accepted.TryGetValue(r.Position, out var old) && old != r.Value ||
                    accepted.Any(a => a.Key != r.Position && a.Value.Id == r.Value.Item1))) return false;
                foreach (var r in rows) accepted[r.Position] = r.Value;
                return true;
            }
            int posts = 0;
            bool reliable = false;
            using var http = new HttpClient(new ReviewHub((path, body) =>
            {
                if (path.EndsWith("status")) return Reply(new { protocolVersion = 2, receivedThrough = accepted.Count });
                posts++;
                if (delayed.Count > 0 && (reliable || seed == 0 || random.Next(2) == 0))
                {
                    Accept(delayed[0]); delayed.RemoveAt(0);
                }
                if (!reliable && (seed == 0 ? posts == 1 : random.Next(3) == 0))
                {
                    delayed.Add(body.Clone()); throw new HttpRequestException();
                }
                var ok = Accept(body);
                if (!reliable && (seed == 0 ? posts == 2 : random.Next(3) == 0)) throw new HttpRequestException();
                return ok ? Reply(new { protocolVersion = 2, deviceId = "demo", receivedThrough = accepted.Count }) :
                    new(HttpStatusCode.Conflict) { Content = JsonContent.Create(new { protocolVersion = 2, code = "eventConflict" }) };
            }));
            var vault = new FakePlatform(); await vault.SaveAsync("fixture", "example", default);
            using var profile = new DeviceProfile(folder.FullName, new Uri("https://example.test"), http, vault);
            foreach (var (k,v) in new[] { ("device","demo"), ("vault","fixture"), ("confirmed","0"), ("highest","0"), ("claude","on") }) profile.Set(k,v);
            var collector = new ActivityCollector(profile, FileIdentity.FromHandle);
            var expected = new HashSet<(string, string, string)>();
            foreach (var (place, start) in new[] { ("C", 300), ("A", 100), ("B", 200) })
            {
                profile.Run("INSERT INTO places VALUES($p0,$p0,1)", place);
                profile.Run("INSERT INTO spans VALUES('claude',$p0,$p1,$p2)",place,start,start+10);
                string Stamp(int s) => DateTimeOffset.FromUnixTimeSeconds(s).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ssZ");
                expected.Add((place,Stamp(start),Stamp(start+10)));
                profile.RebuildUnsent(); collector.Queue(0);
                try { await profile.Send(default); } catch (Exception e) when (e is HttpRequestException or ReceiptWait) { }
            }
            reliable = true;
            for (int i=0;i<8;i++)
            {
                profile.ResumeRecovery();
                try { await profile.Send(default); } catch (ReceiptWait) { }
            }
            Check(expected.SetEquals(accepted.Values.Select(v => (v.Place,v.Start,v.End))), $"All authorized intervals arrive after consecutive setup saves, seed {seed}");
        }
        finally { folder.Delete(true); }
    }
    static async Task MaterialVersions()
    {
        var folder = Directory.CreateTempSubdirectory("example-version-");
        try
        {
            var logs = folder.CreateSubdirectory("logs");
            var cwd = folder.CreateSubdirectory("place").FullName;
            int calls = 0, phase = 0;
            using var http = new HttpClient(new ReviewHub((_,body) =>
            {
                calls++;
                if (phase == 0) return new(HttpStatusCode.UnprocessableEntity);
                var items = body.GetProperty("items").EnumerateArray().ToArray();
                if (phase == 1 && items.Any(i => i.GetProperty("text").GetString()=="sample 7")) return new(HttpStatusCode.BadRequest);
                return Reply(new { protocolVersion=2, deviceId="demo", accepted=items.Select(i=>i.GetProperty("materialId").GetString()).ToArray() });
            }));
            File.WriteAllLines(Path.Combine(logs.FullName,"rollout-example.jsonl"), new[]{Event(1,"session_meta",new{id="example",cwd})}
                .Concat(Enumerable.Range(0,20).Select(i=>Event(i+2,"event_msg",Item("UserMessage",i.ToString(),"sample "+i)))));
            var vault = new FakePlatform(); await vault.SaveAsync("fixture","example",default);
            foreach (var version in new[]{"one","one","two","three"})
            {
                using var p = new DeviceProfile(folder.FullName,new Uri("https://example.test"),http,vault,version);
                p.Set("device","demo"); p.Set("vault","fixture");
                var c = new ActivityCollector(p,FileIdentity.FromHandle);
                c.Collect("codex",logs.FullName,0,100,default); p.Run("UPDATE places SET enabled=2");
                var m = new ReportMaterials(p,c,FileIdentity.FromHandle);
                phase = version switch { "one"=>0, "two"=>1, _=>2 };
                try { await m.Scan("codex",logs.FullName,0,100,default); }
                catch(HttpRequestException e) when(e.StatusCode==HttpStatusCode.UnprocessableEntity && phase==0) { }
                Check(phase != 0 || calls == 1 && p.Rows("SELECT 1 FROM material_rejected").Count == 0, "Unsupported version pauses the batch across restart");
                Check(p.Rows("SELECT 1 FROM material_receipts").Count == (phase == 0 ? 0 : phase == 1 ? 19 : 20), "Version change retries rejected materials");
            }
        }
        finally { folder.Delete(true); }
    }
    static void MaterialTextAndNames()
    {
        string? Extract(string input) => ReportMaterials.Extract("claude",JsonSerializer.SerializeToElement(new {type="user",uuid="example",message=new {role="user",content=input}}))?.Text;
        foreach (var tag in new[]{"bash-input","bash-stdout","bash-stderr","user-prompt-submit-hook","task-notification","system-reminder","command-name","local-command-output"})
        {
            var wrapper = $"<{tag}>\nautomatic\n</{tag}>";
            Check(Extract(wrapper+wrapper)==null && Extract(wrapper+"\n修正\n"+wrapper)=="修正", "Strip known envelopes and retain surrounding requests");
            Check(Extract("例 "+wrapper)==(tag=="system-reminder" ? "例" : "例 "+wrapper), "Inline markup remains part of the request");
        }
        Check(Extract("<system-reminder>\n<system-reminder>internal</system-reminder>\ninternal</system-reminder>\n例")=="例","Nested automatic envelopes remain private");
        foreach(var prose in new[]{"<section>例</section>","例 This session is being continued の意味は？"})
            Check(Extract(prose)==prose,"Preserve literal markup and quoted headings");
        Check(Extract("作業の続き\nYou are working inside Example. You are a dispatched worker.")=="作業の続き","Strip appended dispatch");
        foreach(var sample in new[]{new string('a',60000),string.Concat(Enumerable.Repeat("a-b.c_",10000)),string.Concat(Enumerable.Repeat("INFO /api/example\n",60000))})
        {
            var text = ReportMaterials.Clean(Extract(sample)!,"場所");
            Check(text.Length is >0 and <=4000,"Bound long inputs before filtering");
        }
        foreach (var human in new[]{"例\n# AGENTS.md の見出しを変える", "<command-palette> の色を直す"})
            Check(Extract(human)==human, "Human headings and custom elements survive extraction");
        Check(Extract("<ide_opened_file>example</ide_opened_file>")==null,"IDE notification excluded");
        var longReport = new string('先',3000) + new string('中',13000) + string.Concat(Enumerable.Repeat("🌱",900));
        Check(ReportMaterials.Clean(Extract(longReport)!,"場所")==new string('先',3000)+"\n［省略］\n"+string.Concat(Enumerable.Repeat("🌱",900)), "Retain both ends in Unicode code points");
        var key = "-----BEGIN PRIVATE KEY-----\n"+new string('x',6000)+"\n-----END PRIVATE KEY-----\n";
        var credentials = key + new string('a',2020)+" https://example:"+new string('z',3000)+"@example.test/end";
        Check(!ReportMaterials.Clean(Extract(credentials)!,"場所").Contains('z'),"Mask entire credentials before shortening");
        foreach (var paste in new[] { string.Concat(Enumerable.Repeat(new string('a', 63) + "\n", 4800)), new string('A', 1500000), string.Concat(Enumerable.Repeat("curl ", 40000)) })
        {
            var text = ReportMaterials.Clean(Extract("password=example-credential\n" + paste)!, "場所");
            Check((text.Contains("省略") || text.EndsWith("[伏せ字]", StringComparison.Ordinal)) && !text.Contains("example-credential"), "Expensive pasted text retains an omission mark and hides credentials");
        }
        var boundary = new string('x',3970)+" password=example-value"+new string('z',8000);
        Check(!ReportMaterials.Clean(boundary,"場所").Contains("example"),"Redact across truncation boundary");
        var folder = Directory.CreateTempSubdirectory("example-origins-");
        try
        {
            var repo = folder.CreateSubdirectory("repo"); var sub = repo.CreateSubdirectory("sub");
            void Git(params string[] args)
            {
                var info=new ProcessStartInfo("git"){WorkingDirectory=repo.FullName,UseShellExecute=false,CreateNoWindow=true};
                foreach(var arg in args) info.ArgumentList.Add(arg);
                using var process=Process.Start(info)!; process.WaitForExit(); Check(process.ExitCode==0,"Configure fixture origin");
            }
            Git("init","-q");
            using var http=new HttpClient(); using var profile=new DeviceProfile(folder.FullName,new Uri("https://example.test"),http,new FakePlatform());
            var logs=folder.CreateSubdirectory("logs");
            File.WriteAllLines(Path.Combine(logs.FullName,"rollout-test.jsonl"),[Event(1,"session_meta",new{id="example",cwd=repo.FullName}),Event(2,"turn_context",new{cwd=sub.FullName})]);
            var collector=new ActivityCollector(profile,FileIdentity.FromHandle);
            collector.Collect("codex",logs.FullName,0,100,default);
            Check(collector.Resolved.Values.Distinct().Count()==1 && profile.Rows("SELECT label FROM places").Single()[0]=="repo","Root and subdirectory share the no-origin workspace");
            var config=Path.Combine(folder.FullName,"ssh-config");
            File.WriteAllText(config,"Host example-alias\n  HostName example.test\n");
            foreach(var (remote,host) in new[]{("example-alias:Owner/Repo.git","example.test"),("user@other-alias:Owner/Repo.git","other-alias"),("http://example.test/Owner/Repo.git","example.test"),("ssh://user@example.test:22/Owner/Repo.git","example.test")})
            {
                Git("config","remote.origin.url",remote);
                Check(ActivityCollector.WorkspaceName(sub.FullName,config)==host+"/owner/repo","Resolve supported origins locally");
            }
        }
        finally { folder.Delete(true); }
    }
}
