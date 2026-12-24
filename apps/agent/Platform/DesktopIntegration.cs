using System.Diagnostics;
using System.Runtime.Versioning;
using System.Xml.Linq;
using Microsoft.Win32;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Platform;

public sealed class WebLauncher(Uri uri) : IWebLauncher
{
    public ValueTask OpenAsync(CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (!uri.IsAbsoluteUri || (uri.Scheme != "http" && uri.Scheme != "https"))
            throw new InvalidOperationException("Invalid Web address.");
        Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true })?.Dispose();
        return ValueTask.CompletedTask;
    }
}

public abstract class LoginStartup(string executable, bool demo) : ILoginStartup
{
    protected string Executable { get; } = executable;
    protected bool Demo { get; } = demo;
    protected string Name => Demo ? "org.projectmanagement.agent.demo" : "org.projectmanagement.agent";

    public static LoginStartup Create(string executable, bool demo) => OperatingSystem.IsWindows()
        ? new WindowsStartup(executable, demo) : OperatingSystem.IsMacOS()
        ? new MacStartup(executable, demo) : throw new PlatformNotSupportedException();

    protected abstract bool Enabled();
    protected abstract void Set(bool enabled);

    public ValueTask<bool> IsEnabledAsync(CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        return ValueTask.FromResult(Enabled());
    }

    public ValueTask SetEnabledAsync(bool enabled, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        Set(enabled);
        return ValueTask.CompletedTask;
    }

    [SupportedOSPlatform("windows")]
    private sealed class WindowsStartup(string exe, bool demo) : LoginStartup(exe, demo)
    {
        private const string Run = @"Software\Microsoft\Windows\CurrentVersion\Run";
        protected override bool Enabled()
        {
            using var key = Registry.CurrentUser.OpenSubKey(Run);
            return key?.GetValue(Name) is string;
        }

        protected override void Set(bool enabled)
        {
            using var key = Registry.CurrentUser.CreateSubKey(Run);
            if (enabled) key.SetValue(Name, $"\"{Executable}\" --background" + (Demo ? " --demo" : ""));
            else key.DeleteValue(Name, throwOnMissingValue: false);
        }
    }

    private sealed class MacStartup(string exe, bool demo) : LoginStartup(exe, demo)
    {
        private string PathName => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            "Library", "LaunchAgents", Name + ".plist");
        protected override bool Enabled() => File.Exists(PathName);

        protected override void Set(bool enabled)
        {
            if (!enabled) { if (Enabled()) File.Delete(PathName); return; }
            var target = PathName;
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            var args = new XElement("array", new XElement("string", Executable), new XElement("string", "--background"));
            if (Demo) args.Add(new XElement("string", "--demo"));
            var document = new XDocument(new XElement("plist", new XAttribute("version", "1.0"),
                new XElement("dict", new XElement("key", "Label"), new XElement("string", Name),
                    new XElement("key", "ProgramArguments"), args, new XElement("key", "RunAtLoad"), new XElement("true"))));
            var temp = target + ".new";
            try { document.Save(temp); File.Move(temp, target, overwrite: true); }
            finally { File.Delete(temp); }
        }
    }
}
