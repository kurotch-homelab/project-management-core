#if AGENT_FIXTURE
using ProjectManagement.Agent.Platform;
using ProjectManagement.Agent.Sync;

namespace ProjectManagement.Agent.Desktop;

// Compiled only into the integration-test publish. Production transport always uses system TLS.
internal static class PublishedFixture
{
    sealed class Loopback(int port):DelegatingHandler(new HttpClientHandler{AllowAutoRedirect=false,UseProxy=false})
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,CancellationToken token){
            request.RequestUri=new UriBuilder("http","127.0.0.1",port,request.RequestUri!.AbsolutePath).Uri;
            return base.SendAsync(request,token);
        }
    }
    public static async Task<int> Run(string directory,int port,string phase)
    {
        using var http=new HttpClient(new Loopback(port));var vault=CredentialStore.Create();
        var origin=new Uri("https://"+new DirectoryInfo(directory).Name+".example.test");
        using var p=new DeviceProfile(directory,origin,http,vault);
        var code="123456789ABCDEFGHJKM";
        if(phase=="clean"){await vault.DeleteAsync("pair-"+DeviceProfile.Hash(origin.AbsoluteUri+code),default);return 0;}
        if(phase=="first"){
            await p.Register(code,"試験端末",default);
            var c=new ActivityCollector(p,FileIdentity.FromHandle,_=>"example-place");p.Set("claude","on");
            c.Collect("claude",Path.Combine(directory,"logs"),0,1900000000,default);
            p.Run("UPDATE places SET enabled=1");c.Queue(0);
            await p.Status("1.0",default);
            try{await p.Send(default);}catch(HttpRequestException){return 0;}return 1;
        }
        await p.Send(default);return p.Get("confirmed")=="1"?0:1;
    }
}
#endif
