using System.Runtime.InteropServices;
using System.Xml.Linq;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Platform;

internal interface IMainAppService
{
    int Status { get; }
    void Set(bool enabled);
}

internal sealed class MainAppService : IMainAppService
{
    const string ObjC = "/usr/lib/libobjc.A.dylib";
    static readonly nint Framework = NativeLibrary.Load("/System/Library/Frameworks/ServiceManagement.framework/ServiceManagement");
    [DllImport(ObjC)] static extern nint objc_getClass(string name);
    [DllImport(ObjC)] static extern nint sel_registerName(string name);
    [DllImport(ObjC, EntryPoint = "objc_msgSend")] static extern nint Send(nint obj, nint selector);
    [DllImport(ObjC, EntryPoint = "objc_msgSend")] static extern byte Change(nint obj, nint selector, out nint error);
    [DllImport(ObjC, EntryPoint = "objc_msgSend")] static extern nint Parameter(nint obj, nint selector, uint keyword);
    readonly nint service;
    public MainAppService()
    {
        _ = Framework;
        service = Send(objc_getClass("SMAppService"), sel_registerName("mainAppService"));
        if (service == 0) throw new PlatformNotSupportedException();
    }
    public int Status => (int)Send(service, sel_registerName("status"));
    public void Set(bool enabled)
    {
        // Both enabled and awaiting approval are registered states.
        if ((Status is 1 or 2) == enabled) return;
        if (Change(service, sel_registerName(enabled ? "registerAndReturnError:" : "unregisterAndReturnError:"), out _) == 0)
            throw new IOException("ログイン項目を変更できません。システム設定のログイン項目を確認してください。");
    }

    public static bool LoginLaunch()
    {
        var manager = Send(objc_getClass("NSAppleEventManager"), sel_registerName("sharedAppleEventManager"));
        var e = Send(manager, sel_registerName("currentAppleEvent"));
        var data = Parameter(e, sel_registerName("paramDescriptorForKeyword:"), 0x70726f70); // 'prop'
        return Send(e, sel_registerName("eventID")) == 0x6f617070 && Send(data, sel_registerName("enumCodeValue")) == 0x6c676974; // 'oapp', 'lgit'
    }
}

internal sealed class MacLogin : ILoginModeStartup
{
    readonly bool demo;
    readonly IMainAppService service;
    readonly string marker;
    readonly IStartupEntries legacy;

    internal MacLogin(bool demo, IMainAppService service, IStartupEntries legacy, string root)
    {
        this.demo = demo;
        this.service = service;
        this.legacy = legacy;
        marker = Path.Combine(root, AgentStorage.LoginModeFile);
        var old = legacy.Read(AgentStorage.LoginId) ?? legacy.Read(AgentStorage.DemoLoginId);
        if (old == null) return;
        string[]? args;
        try { args = XElement.Parse(old).Descendants("array").FirstOrDefault()?.Elements("string").Select(x => x.Value).ToArray(); }
        catch (System.Xml.XmlException) { return; }
        if (args is not ([_, "--background"] or [_, "--background", "--demo"])) return;
        try
        {
            service.Set(true);
            SetMode(args.Length == 3);
            LoginStartup.RemoveEntries(legacy);
        }
        catch (IOException)
        {
            // The earlier login item remains usable if registration needs repair.
            // Retry migration on the next start.
        }
    }

    void SetMode(bool forDemo)
    {
        if (forDemo) File.WriteAllText(marker, "");
        else File.Delete(marker);
    }
    public ValueTask<LoginMode> GetModeAsync(CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        return ValueTask.FromResult(service.Status switch {
            1 => File.Exists(marker) ? LoginMode.Demo : LoginMode.Normal,
            2 => LoginMode.Invalid,
            _ => LoginMode.Off
        });
    }
    public async ValueTask<bool> IsEnabledAsync(CancellationToken token) =>
        await GetModeAsync(token) == (demo ? LoginMode.Demo : LoginMode.Normal);
    public ValueTask SetEnabledAsync(bool enabled, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (enabled) { service.Set(true); SetMode(demo); LoginStartup.RemoveEntries(legacy); }
        else if (File.Exists(marker) == demo) { service.Set(false); SetMode(false); LoginStartup.RemoveEntries(legacy); }
        return ValueTask.CompletedTask;
    }
}
