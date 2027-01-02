using System.Runtime.InteropServices;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Platform;

public sealed class WebLauncher(Uri uri) : IWebLauncher
{
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern nint ShellExecuteW(nint window, string verb, string file, string? args, string? directory, int show);
    const string CoreFoundation = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation";
    [DllImport(CoreFoundation)] static extern nint CFURLCreateWithBytes(nint allocator, byte[] bytes, nint size, uint encoding, nint baseUrl);
    [DllImport(CoreFoundation)] static extern void CFRelease(nint value);
    [DllImport("/System/Library/Frameworks/CoreServices.framework/CoreServices")] static extern int LSOpenCFURLRef(nint url, nint opened);
    public ValueTask OpenAsync(CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (!uri.IsAbsoluteUri || (uri.Scheme != "http" && uri.Scheme != "https"))
            throw new InvalidOperationException("Invalid Web address.");
        // Hand the URL to the user's default browser; its lifetime belongs to the OS.
        if (OperatingSystem.IsWindows())
        {
            if (ShellExecuteW(0, "open", uri.AbsoluteUri, null, null, 1) <= 32) throw new IOException();
        }
        else if (OperatingSystem.IsMacOS())
        {
            var bytes = System.Text.Encoding.UTF8.GetBytes(uri.AbsoluteUri);
            var url = CFURLCreateWithBytes(0, bytes, bytes.Length, 0x08000100, 0);
            if (url == 0) throw new IOException();
            try { if (LSOpenCFURLRef(url, 0) != 0) throw new IOException(); }
            finally { CFRelease(url); }
        }
        else throw new PlatformNotSupportedException();
        return ValueTask.CompletedTask;
    }
}
