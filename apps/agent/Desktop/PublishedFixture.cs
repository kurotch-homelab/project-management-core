#if AGENT_FIXTURE
using ProjectManagement.Agent.Platform;
using ProjectManagement.Agent.Sync;

namespace ProjectManagement.Agent.Desktop;

// Compiled only into the integration-test publish. Production transport always uses system TLS.
internal static class PublishedFixture
{
    sealed class Loopback(int port,bool loseReceipt):DelegatingHandler(new HttpClientHandler{AllowAutoRedirect=false,UseProxy=false})
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,CancellationToken token){
            request.RequestUri=new UriBuilder("http","127.0.0.1",port,request.RequestUri!.AbsolutePath).Uri;
            var response=await base.SendAsync(request,token);
            if(loseReceipt && response.IsSuccessStatusCode && request.RequestUri.AbsolutePath=="/v1/device-materials"){
                response.Dispose();throw new HttpRequestException("Synthetic lost receipt");
            }
            return response;
        }
    }
    public static async Task<int> Run(string directory,int port,string phase)
    {
        using var http=new HttpClient(new Loopback(port,phase=="server-lose"));var vault=CredentialStore.Create();
        var origin=new Uri("https://"+new DirectoryInfo(directory).Name+".example.test");
        using var p=new DeviceProfile(directory,origin,http,vault);
        var code="123456789ABCDEFGHJKM";
        if(phase=="server-register"){
            await p.Register(await Console.In.ReadToEndAsync(),"Example device",default);return 0;
        }
        if(phase is "server-discover" or "server-send" or "server-lose"){
            var collector=new ActivityCollector(p,FileIdentity.FromHandle);
            var materials=new ReportMaterials(p,collector,FileIdentity.FromHandle);
            var now=DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            string[] sources=["claude","codex"];
            foreach(var source in sources){
                var root=ActivityCollector.Root(source);
                if(root!=Path.Combine(directory,source,source=="claude"?"projects":"sessions"))return 1;
                p.Set(source,"on");
                collector.Collect(source,root,0,now,default);
            }
            if(phase=="server-discover"){
                if(!p.Rows("SELECT label FROM places WHERE enabled=0 ORDER BY label")
                    .Select(row=>row[0]).SequenceEqual(["example-place","example-second"]))return 1;
            }else if(phase=="server-lose"){
                p.Run("UPDATE places SET enabled=2 WHERE label IN ('example-place','example-second')");
            }
            collector.Queue(0);await p.Send(default);await p.Status(DeviceProfile.Version,default);
            try{
                foreach(var source in sources)await materials.Scan(source,ActivityCollector.Root(source),0,now,default);
            }catch(HttpRequestException e)when(phase=="server-lose"&&e.Message=="Synthetic lost receipt"){return 0;}
            return phase=="server-lose"?1:0;
        }
        if(phase is "server-claude" or "server-codex"){
            var provider=phase["server-".Length..];
            p.Set("generation","on");await new ReportGeneration(p,[new StdinReportWriter(provider,Environment.ProcessPath!,["--report-host",provider,""])]).Poll(default);
            return 0;
        }
        if(phase=="server-generate"){
            p.Set("generation","on");await new ReportGeneration(p,[new StdinReportWriter("codex",Environment.ProcessPath!,["--draft-fixture"])]).Poll(default);
            return 0;
        }
        if(phase=="server-revoked"){
            try{await p.Status(DeviceProfile.Version,default);return 1;}catch(HttpRequestException e)when(e.StatusCode==System.Net.HttpStatusCode.Unauthorized){return 0;}
        }
        if(phase=="server-clean"){if(p.Get("vault")!="")await vault.DeleteAsync(p.Get("vault"),default);return 0;}
        if(phase=="clean"){await vault.DeleteAsync("pair-"+DeviceProfile.Hash(origin.AbsoluteUri+code),default);return 0;}
        if(phase=="first"){
            await p.Register(code,"試験端末",default);
            var c=new ActivityCollector(p,FileIdentity.FromHandle,_=>"example-place");p.Set("claude","on");
            c.Collect("claude",Path.Combine(directory,"logs"),0,1900000000,default);
            p.Run("UPDATE places SET enabled=1");c.Queue(0);
            await p.Status(DeviceProfile.Version,default);
            try{await p.Send(default);}catch(HttpRequestException){return 0;}return 1;
        }
        await p.Send(default);return p.Get("confirmed")=="1"?0:1;
    }
}
#endif
