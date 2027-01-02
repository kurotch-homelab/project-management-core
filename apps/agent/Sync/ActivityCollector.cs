using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

namespace ProjectManagement.Agent.Sync;

public sealed class ActivityCollector(DeviceProfile profile, Func<SafeFileHandle,string> identify,
    Func<string,string?>? resolveForTest = null)
{
    readonly Dictionary<string,string?> resolved = [];
    readonly Dictionary<string,(long Size,long Modified)> unchanged = [];
    static readonly EnumerationOptions Options = new() { RecurseSubdirectories=true, IgnoreInaccessible=true,
        AttributesToSkip=FileAttributes.ReparsePoint, MaxRecursionDepth=64 };
    public static string Root(string source) => Path.Combine(
        Environment.GetEnvironmentVariable(source=="claude"?"CLAUDE_CONFIG_DIR":"CODEX_HOME") ??
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),"."+source),
        source=="claude"?"projects":"sessions");
    public void Collect(string source,string root,long from,long now,CancellationToken token)
    {
        if(!Directory.Exists(root)) return;
        foreach(var path in Directory.EnumerateFiles(root,source=="claude"?"*.jsonl":"rollout-*.jsonl",Options)) {
            token.ThrowIfCancellationRequested();
            try {
                var file=new FileInfo(path);
                var mark=(file.Length,file.LastWriteTimeUtc.Ticks);
                if(unchanged.TryGetValue(path,out var previous)&&previous==mark) continue;
                using var input=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete,65536);
                var id=DeviceProfile.Hash(source+identify(input.SafeFileHandle));
                Read(source,input,id,from,now,token);
                unchanged[path]=mark;
            } catch(IOException) {} catch(UnauthorizedAccessException) {}
        }
    }
    static string Stamp(Stream input,long n)
    {
        input.Position=Math.Max(0,n-64);
        Span<byte> buf=stackalloc byte[(int)(n-input.Position)];
        input.ReadExactly(buf);
        return Convert.ToHexString(SHA256.HashData(buf));
    }
    void Read(string source,Stream input,string id,long from,long now,CancellationToken token)
    {
        var cursor=profile.Rows("SELECT n,cwd,stamp FROM cursors WHERE id=$p0",id).FirstOrDefault();
        long n=cursor==null?0:long.Parse(cursor[0]);
        var place=cursor?[1]??"";
        if(input.Length<n || cursor!=null && Stamp(input,n)!=cursor[2]) {n=0;place="";}
        input.Position=n;
        using var reader=new BufferedStream(input,65536);
        using var line=new MemoryStream();
        using var tx=profile.Transaction();
        long end=n, complete=n;
        for(int b;(b=reader.ReadByte())!=-1;) {
            end++;
            if(b!=10){if(line.Length<=8*1024*1024)line.WriteByte((byte)b);continue;}
            token.ThrowIfCancellationRequested();
            if(line.Length is >0 and <=8*1024*1024) {
                try {
                    using var doc=JsonDocument.Parse(line.GetBuffer().AsMemory(0,(int)line.Length));
                    Parse(source,doc.RootElement,ref place,from,now);
                } catch(JsonException) {}
            }
            line.SetLength(0);complete=end;
        }
        profile.Run("INSERT OR REPLACE INTO cursors VALUES($p0,$p1,$p2,$p3)",id,complete,place,Stamp(input,complete));
        tx.Commit();
    }
    static string S(JsonElement e,string k) => e.ValueKind==JsonValueKind.Object && e.TryGetProperty(k,out var v) && v.ValueKind==JsonValueKind.String ? v.GetString()!:"";
    string Place(string cwd)
    {
        if(!Path.IsPathFullyQualified(cwd))return "";
        if(resolved.TryGetValue(cwd,out var hit))return hit??"";
        var lookup="folder-"+DeviceProfile.Hash(cwd);
        var label=resolveForTest!=null?resolveForTest(cwd):Directory.Exists(cwd)?WorkspaceName(cwd):null;
        if(label==null)return resolved[cwd]=profile.Get(lookup);
        var k=DeviceProfile.Hash(label.Contains('/')?"repo:"+label:"folder:"+cwd);
        profile.Set(lookup,k);
        profile.Run("INSERT OR IGNORE INTO places(k,label) VALUES($p0,$p1)",k,label);
        return resolved[cwd]=k;
    }
    public static string? WorkspaceName(string cwd)
    {
        var dir=new DirectoryInfo(cwd);
        for(;dir!=null;dir=dir.Parent) {
            if(!Path.Exists(Path.Combine(dir.FullName,".git")))continue;
            var start=new ProcessStartInfo("git"){UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true,WorkingDirectory=dir.FullName};
            foreach(var arg in new[]{"config","--local","--get","remote.origin.url"})start.ArgumentList.Add(arg);
            try {
                using var p=Process.Start(start);if(p==null)return null;
                var output=p.StandardOutput.ReadToEndAsync();
                if(!p.WaitForExit(3000)){p.Kill(true);return null;}
                var remote=output.GetAwaiter().GetResult().Trim();
                if(!remote.Contains("://") && remote.Contains(':'))remote="ssh://"+remote.Replace(':','/');
                if(!Uri.TryCreate(remote,UriKind.Absolute,out var uri)||uri.IsFile||uri.Host.Length==0)return null;
                var parts=uri.AbsolutePath.Trim('/').Split('/');
                if(parts.Length<2)return null;
                var name=(uri.IdnHost+"/"+string.Join("/",parts)).ToLowerInvariant();
                if(name.EndsWith(".git"))name=name[..^4];
                return Valid(name)?name:null;
            }catch(System.ComponentModel.Win32Exception){return null;}
        }
        var label=new DirectoryInfo(cwd).Name;
        return Valid(label)?label:null;
    }
    public static bool Valid(string s)=>s.Length is >0 and <=200 && s.Trim()==s && !s.Any(char.IsControl);
    void Parse(string source,JsonElement e,ref string place,long from,long now)
    {
        if(e.ValueKind!=JsonValueKind.Object)return;
        var kind=S(e,"type"); var cwd=S(e,"cwd");
        e.TryGetProperty("payload",out var payload);
        if(cwd=="" && kind is "session_meta" or "turn_context")cwd=S(payload,"cwd");
        if(cwd!="")place=Place(cwd);
        if(place=="" || !DateTimeOffset.TryParse(S(e,"timestamp"),CultureInfo.InvariantCulture,DateTimeStyles.RoundtripKind,out var at))return;
        long t=at.ToUnixTimeSeconds();if(t<from||t>=now)return;
        var uuid=S(e,"uuid");
        var id=DeviceProfile.Hash(source+"|"+(uuid!=""?uuid:place+"|"+S(e,"timestamp")+"|"+kind+"|"+S(payload,"type")+"|"+S(payload,"call_id")));
        if(profile.Rows("SELECT 1 FROM seen WHERE id=$p0",id).Count!=0)return;
        profile.Run("INSERT INTO seen VALUES($p0,$p1,$p2,$p3)",id,source,place,t);
        Span(source,place,t,t+1);
        if(source=="codex" && kind=="response_item"){
            var type=S(payload,"type");
            if(type is "function_call" or "custom_tool_call")Tool(source,place,S(payload,"call_id"),S(payload,"name"),t,false);
            if(type is "function_call_output" or "custom_tool_call_output")Tool(source,place,S(payload,"call_id"),"",t,true);
        }
        if(source=="claude"&&e.TryGetProperty("message",out var m)&&m.ValueKind==JsonValueKind.Object&&m.TryGetProperty("content",out var c)&&c.ValueKind==JsonValueKind.Array)
            foreach(var item in c.EnumerateArray()) {
                if(S(item,"type")=="tool_use")Tool(source,place,S(item,"id"),S(item,"name"),t,false);
                if(S(item,"type")=="tool_result")Tool(source,place,S(item,"tool_use_id"),"",t,true);
            }
    }
    void Tool(string source,string p,string call,string name,long t,bool result)
    {
        if(call=="" || name is "AskUserQuestion" or "ExitPlanMode" or "request_user_input" or "request_user_input_async")return;
        var key=DeviceProfile.Hash(source+"|"+p+"|"+call);
        if(!result){profile.Run("INSERT OR IGNORE INTO calls VALUES($p0,$p1,$p2)",key,p,t);return;}
        var row=profile.Rows("SELECT t FROM calls WHERE id=$p0",key).FirstOrDefault();
        if(row==null)return;
        var start=long.Parse(row[0]);if(start<t)Span(source,p,start,t);
        profile.Run("DELETE FROM calls WHERE id=$p0",key);
    }
    void Span(string src,string p,long s,long e)
    {
        var hit=profile.Rows("SELECT MIN(s),MAX(e) FROM spans WHERE source=$p0 AND place=$p1 AND s<=$p2 AND e>=$p3",src,p,e+59,s-59)[0];
        if(hit[0]!=""){
            profile.Run("DELETE FROM spans WHERE source=$p0 AND place=$p1 AND s<=$p2 AND e>=$p3",src,p,e+59,s-59);
            s=Math.Min(s,long.Parse(hit[0]));e=Math.Max(e,long.Parse(hit[1]));
        }
        profile.Run("INSERT INTO spans VALUES($p0,$p1,$p2,$p3)",src,p,s,e);
    }
    public void Reset(){unchanged.Clear();profile.Run("DELETE FROM cursors");}
    public void Queue(long from)
    {
        if(profile.Get("device")=="")return;
        using var tx=profile.Transaction();var highest=long.Parse(profile.Get("highest"));
        foreach(var a in profile.Rows("SELECT place,label,s,e,source FROM spans JOIN places ON place=k WHERE enabled>0 AND e>$p0 AND source IN (SELECT k FROM settings WHERE v='on') ORDER BY s",from)) {
            var p=a[0];long start=Math.Max(from,long.Parse(a[2])),end=long.Parse(a[3]);
            void Add(long s,long e){
                while(s<e){long next=Math.Min(s+86400,e);
                    profile.Run("INSERT INTO pending VALUES($p0,$p1,$p2,$p3,$p4,$p5,$p6)",++highest,Guid.NewGuid().ToString("N"),s,next,a[1],p,a[4]);s=next;}
            }
            var saved=profile.Rows("SELECT s,e FROM delivered WHERE place=$p0 AND s<=$p1 AND e>=$p2 ORDER BY s",p,end,start);
            long cursor=start;
            foreach(var span in saved){Add(cursor,Math.Min(end,long.Parse(span[0])));cursor=Math.Max(cursor,long.Parse(span[1]));}
            Add(cursor,end);
            if(saved.Count==1 && long.Parse(saved[0][0])<=start && long.Parse(saved[0][1])>=end)continue;
            profile.Run("DELETE FROM delivered WHERE place=$p0 AND s<=$p1 AND e>=$p2",p,end,start);
            profile.Run("INSERT INTO delivered VALUES($p0,$p1,$p2)",p,saved.Count==0?start:Math.Min(start,long.Parse(saved[0][0])),Math.Max(end,cursor));
        }
        profile.Set("highest",highest.ToString());tx.Commit();
    }
}
