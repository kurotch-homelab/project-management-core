using System.Runtime.InteropServices;
using Velopack;

namespace ProjectManagement.Agent.Desktop;

internal interface IDesktopUpdates
{
    string Label { get; }
    Task Check(CancellationToken cancellationToken);
    Task Apply(CancellationToken cancellationToken);
}
internal static class DesktopUpdates
{
    internal const string NoUpdateSelector = "updaterDidNotFindUpdate:error:";
    internal static bool SparkleConfigured(string? feed, string? signingKey)
    {
        if (!Uri.TryCreate(feed, UriKind.Absolute, out var url) || url.Scheme != "https" || string.IsNullOrWhiteSpace(signingKey)) return false;
        Span<byte> key = stackalloc byte[32];
        return Convert.TryFromBase64String(signingKey, key, out int size) && size == key.Length;
    }
    public static IDesktopUpdates? Create()
    {
        if (OperatingSystem.IsWindows() && Uri.TryCreate(DeviceWindow.Metadata("AgentUpdateFeed"), UriKind.Absolute, out var feed)
            && feed.Scheme == "https")
        {
            var manager = new UpdateManager(feed.AbsoluteUri); if (manager.IsInstalled) return new WindowsUpdates(manager);
        }
        return OperatingSystem.IsMacOS() ? SparkleUpdates.Create() : null;
    }
    sealed class WindowsUpdates(UpdateManager manager) : IDesktopUpdates
    {
        UpdateInfo? update;
        public string Label => update == null ? "新しい版はありません" : "更新があります";
        public async Task Check(CancellationToken token) => update = await manager.CheckForUpdatesAsync().WaitAsync(token);
        public async Task Apply(CancellationToken token)
        {
            if (update == null) await Check(token);
            if (update == null) return;
            await manager.DownloadUpdatesAsync(update, cancelToken: token);
            manager.ApplyUpdatesAndRestart(update.TargetFullRelease);
        }
    }
    sealed class SparkleUpdates(nint controller) : IDesktopUpdates
    {
        const string ObjC = "/usr/lib/libobjc.A.dylib";
        [DllImport(ObjC)] static extern nint objc_getClass(string name);
        [DllImport(ObjC)] static extern nint sel_registerName(string name);
        [DllImport(ObjC)] static extern nint objc_allocateClassPair(nint parent, string name, nuint extra);
        [DllImport(ObjC)] static extern void objc_registerClassPair(nint type);
        [DllImport(ObjC)] static extern byte class_addMethod(nint type, nint selector, nint implementation, string encoding);
        [DllImport(ObjC, EntryPoint = "objc_msgSend")] static extern nint Msg(nint target, nint sel);
        [DllImport(ObjC, EntryPoint = "objc_msgSend")] static extern nint Arg(nint target, nint sel, nint arg);
        [DllImport(ObjC, EntryPoint = "objc_msgSend")] static extern nint Str(nint target, nint sel, string arg);
        [DllImport(ObjC, EntryPoint = "objc_msgSend")] static extern nint Init(nint target, nint sel, byte start, nint updaterDelegate, nint driverDelegate);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        delegate void UpdateFound(nint self, nint selector, nint updater, nint item);
        static bool available;
        static readonly UpdateFound Found = (_, _, _, _) => available = true;
        static readonly UpdateFound Missing = (_, _, _, _) => available = false;
        static nint observer;
        public string Label => available ? "更新があります" : "更新の確認結果は更新画面に表示されます。";
        public static SparkleUpdates? Create()
        {
            var bundle = Msg(objc_getClass("NSBundle"), sel_registerName("mainBundle"));
            var key = Str(objc_getClass("NSString"), sel_registerName("stringWithUTF8String:"), "SUFeedURL");
            var value = Arg(bundle, sel_registerName("objectForInfoDictionaryKey:"), key);
            var feed = Marshal.PtrToStringUTF8(Msg(value, sel_registerName("UTF8String")));
            var signingKey = Str(objc_getClass("NSString"), sel_registerName("stringWithUTF8String:"), "SUPublicEDKey");
            var signingValue = Arg(bundle, sel_registerName("objectForInfoDictionaryKey:"), signingKey);
            if (!SparkleConfigured(feed, Marshal.PtrToStringUTF8(Msg(signingValue, sel_registerName("UTF8String"))))) return null;
            var frameworks = Msg(bundle, sel_registerName("privateFrameworksPath"));
            var path = Marshal.PtrToStringUTF8(Msg(frameworks, sel_registerName("UTF8String")));
            if (path == null || !NativeLibrary.TryLoad(Path.Combine(path, "Sparkle.framework", "Sparkle"), out _)) return null;
            if (observer == 0)
            {
                var type = objc_allocateClassPair(objc_getClass("NSObject"), "ProjectManagementUpdateObserver", 0);
                if (type == 0) return null;
                class_addMethod(type, sel_registerName("updater:didFindValidUpdate:"), Marshal.GetFunctionPointerForDelegate(Found), "v@:@@");
                class_addMethod(type, sel_registerName(NoUpdateSelector), Marshal.GetFunctionPointerForDelegate(Missing), "v@:@@");
                objc_registerClassPair(type);
                observer = Msg(Msg(type, sel_registerName("alloc")), sel_registerName("init"));
            }
            var allocated = Msg(objc_getClass("SPUStandardUpdaterController"), sel_registerName("alloc"));
            var ctl = Init(allocated, sel_registerName("initWithStartingUpdater:updaterDelegate:userDriverDelegate:"), 1, observer, 0);
            return ctl == 0 ? null : new SparkleUpdates(ctl);
        }
        public Task Check(CancellationToken token) => Task.CompletedTask; // Sparkle schedules checks after initialization.
        public Task Apply(CancellationToken token) { Arg(controller, sel_registerName("checkForUpdates:"), 0); return Task.CompletedTask; }
    }
}
