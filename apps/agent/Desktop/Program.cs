using Avalonia;
using Microsoft.Win32.SafeHandles;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Platform;
using ProjectManagement.Agent.Sync;

namespace ProjectManagement.Agent.Desktop;

internal static class Program
{
    internal const string DemoDevice = "sample-desktop";
    internal const string DemoCredential = "synthetic-loopback-device";
    internal static Uri DemoHub { get; } = new("http://127.0.0.1:43127/");
    internal static Uri LocalWeb { get; } = new("http://127.0.0.1:3000/");

    [STAThread]
    public static int Main(string[] args)
    {
        if (args is [OwnedProcess.HostArgument]) return OwnedProcess.Serve(ReportCli.ProbeCommand).GetAwaiter().GetResult();
        if (args is ["--report-host", "claude" or "codex", var model])
            return ReportCommand.Host(args[1], model).GetAwaiter().GetResult();
        if (OperatingSystem.IsWindows()) ConfigureInstaller(UserDataRemoval.Uninstall).Run();
#if AGENT_FIXTURE
        if(args is ["--draft-fixture"]){
            if(!ReportProcessGroup.StartHost())return 19;
            var prompt=Console.In.ReadToEnd();
            if(!prompt.Contains("Example review finished") || !prompt.Contains("Example diagram completed"))return 19;
            Console.Write("<REPORT>[[P1]]\nExample review finished.\n[[P2]]\nExample diagram completed.\n</REPORT>");return 0;
        }
        if(args is ["--provider-smoke","claude" or "codex"]){
            using var timeout=new CancellationTokenSource(TimeSpan.FromMinutes(2));
            var writer=new StdinReportWriter(args[1],Environment.ProcessPath!,["--report-host",args[1],""]);
            try{var result=writer.Write("Synthetic task: the example review finished. Output exactly <REPORT>.",1000,timeout.Token).GetAwaiter().GetResult();
                return result.Trim()=="<REPORT>"?0:7;}catch(ReportError e){return e.Code=="notSignedIn"?21:e.Code=="limitReached"?22:19;}
        }
        if(args is ["--fixture-v2",var folder,var port,var phase])
            return PublishedFixture.Run(folder,int.Parse(port),phase).GetAwaiter().GetResult();
#endif
        if (!(OperatingSystem.IsWindows() || OperatingSystem.IsMacOS())) return 1;
        if (args.Any(arg => arg is not ("--demo" or "--background"))) return 2;
        return AppBuilder.Configure<AgentApp>().UsePlatformDetect().StartWithClassicDesktopLifetime(args,
            Avalonia.Controls.ShutdownMode.OnExplicitShutdown);
    }

    [System.Runtime.Versioning.SupportedOSPlatform("windows")]
    internal static Velopack.VelopackApp ConfigureInstaller(Action uninstall) =>
        Velopack.VelopackApp.Build().OnBeforeUninstallFastCallback(_ => uninstall());

    internal static FileStream AcquireLease(string folder) => AgentStorage.Lock(folder);

    internal static HttpClient LocalClient(Uri endpoint) => new(new HttpClientHandler
    {
        AllowAutoRedirect = false,
        UseProxy = false
    })
    { BaseAddress = endpoint, Timeout = TimeSpan.FromSeconds(10) };

    internal static Task<Resident> OpenAsync(string folder, bool demo, HttpClient client) =>
        ConnectAsync(folder, demo, client, CredentialStore.Create(), FileIdentity.FromHandle,
            LoginStartup.Create(Environment.ProcessPath!, demo), new WebLauncher(demo ? DemoHub : LocalWeb), new InputSessionMarker(folder));

    internal static async Task<Resident> ConnectAsync(string folder, bool demo, HttpClient client,
        IDeviceCredentialStore vault, Func<SafeFileHandle, string> identify, ILoginModeStartup startup, IWebLauncher web,
        InputSessionMarker marker)
    {
        // A device provisioner for the regular profile will supply its registration identity.
        var device = demo ? DemoDevice : "unprovisioned";
        var input = new ApprovedInput(vault, device + "-selection", marker, identify);
        ValueTask Register(CancellationToken token) => demo
            ? vault.SaveAsync(device, DemoCredential, token) : throw new RegistrationUnavailableException();
        var sync = await DeviceSync.OpenAsync(folder, device, [ApprovedInput.Slot], input, vault, client, web, Register);
        var host = new Resident(sync, input, startup);
        await host.InitializeAsync();
        return host;
    }
}
