using System.Runtime.Versioning;
using System.Xml;
using System.Xml.Linq;
using Microsoft.Win32;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Platform;

public enum LoginMode { Off, Normal, Demo, Conflict, Invalid }

public interface ILoginModeStartup : ILoginStartup
{
    ValueTask<LoginMode> GetModeAsync(CancellationToken token);
}

internal interface IStartupEntries
{
    string? Read(string name);
    void Write(string name, string value);
    void Delete(string name);
}

public sealed class LoginStartup : ILoginModeStartup
{
    private const string Primary = AgentStorage.LoginId;
    private const string LegacyDemo = AgentStorage.DemoLoginId;
    private readonly string executable;
    private readonly bool demo, windows;
    private readonly IStartupEntries entries;

    internal LoginStartup(string executable, bool demo, bool windows, IStartupEntries entries) =>
        (this.executable, this.demo, this.windows, this.entries) = (executable, demo, windows, entries);

    public static ILoginModeStartup Create(string executable, bool demo)
    {
        if (OperatingSystem.IsWindows()) return new LoginStartup(executable, demo, true, new RunEntries());
        if (!OperatingSystem.IsMacOS()) throw new PlatformNotSupportedException();
        var legacy = new LaunchAgents();
        if (OperatingSystem.IsMacOSVersionAtLeast(13))
            return new MacLogin(demo, new MainAppService(), legacy, AgentStorage.Root);
        return new LoginStartup(executable, demo, false, legacy);
    }

    public static bool IsLoginLaunch => OperatingSystem.IsMacOSVersionAtLeast(13) && MainAppService.LoginLaunch();

    public static void RemoveAll()
    {
        IStartupEntries entries = OperatingSystem.IsWindows() ? new RunEntries() : new LaunchAgents();
        try { if (OperatingSystem.IsMacOSVersionAtLeast(13)) new MainAppService().Set(false); }
        finally { RemoveEntries(entries); }
    }

    internal static void RemoveEntries(IStartupEntries entries)
    {
        try { entries.Delete(Primary); }
        finally { entries.Delete(LegacyDemo); }
    }

    public ValueTask<LoginMode> GetModeAsync(CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var primary = entries.Read(Primary);
        var legacy = entries.Read(LegacyDemo);
        if (primary != null && legacy != null) return ValueTask.FromResult(LoginMode.Conflict);
        if (primary == null && legacy == null) return ValueTask.FromResult(LoginMode.Off);
        var name = primary != null ? Primary : LegacyDemo;
        var content = primary ?? legacy!;
        return ValueTask.FromResult(Decode(name, content));
    }

    public async ValueTask<bool> IsEnabledAsync(CancellationToken token) =>
        await GetModeAsync(token) == (demo ? LoginMode.Demo : LoginMode.Normal);

    public ValueTask SetEnabledAsync(bool enabled, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var primary = entries.Read(Primary);
        var legacy = entries.Read(LegacyDemo);
        // Reuse a sole legacy entry. Changing mode is one atomic overwrite. For two
        // legacy entries remove the extra one first; failure can never add a second.
        if (primary != null && legacy != null) entries.Delete(LegacyDemo);
        var name = primary == null && legacy != null ? LegacyDemo : Primary;
        if (enabled) entries.Write(name, Encode(name, demo));
        else if (primary != null || legacy != null)
        {
            var otherMode = demo ? LoginMode.Normal : LoginMode.Demo;
            if (Decode(name, (primary ?? legacy)!) != otherMode) entries.Delete(name);
        }
        return ValueTask.CompletedTask;
    }

    private string Encode(string name, bool forDemo)
    {
        if (windows) return $"\"{executable}\" --background" + (forDemo ? " --demo" : "");
        var args = new XElement("array", new XElement("string", executable), new XElement("string", "--background"));
        if (forDemo) args.Add(new XElement("string", "--demo"));
        return new XElement("plist", new XAttribute("version", "1.0"), new XElement("dict",
            new XElement("key", "Label"), new XElement("string", name),
            new XElement("key", "ProgramArguments"), args, new XElement("key", "RunAtLoad"), new XElement("true"))).ToString();
    }

    private LoginMode Decode(string name, string content)
    {
        // Accept the command lines and property lists produced by both app versions.
        if (windows)
        {
            if (content == Encode(name, true)) return LoginMode.Demo;
            if (content == Encode(name, false)) return LoginMode.Normal;
        }
        else
        {
            try
            {
                var plist = XElement.Parse(content);
                if (XNode.DeepEquals(plist, XElement.Parse(Encode(name, true)))) return LoginMode.Demo;
                if (XNode.DeepEquals(plist, XElement.Parse(Encode(name, false)))) return LoginMode.Normal;
            }
            catch (XmlException) { }
        }
        return LoginMode.Invalid;
    }

    [SupportedOSPlatform("windows")]
    internal sealed class RunEntries(string prefix = "") : IStartupEntries
    {
        private const string Run = @"Software\Microsoft\Windows\CurrentVersion\Run";
        public string? Read(string name)
        {
            using var key = Registry.CurrentUser.OpenSubKey(Run);
            return key?.GetValue(prefix + name) switch { null => null, string value => value, _ => "" };
        }
        public void Write(string name, string value)
        {
            using var key = Registry.CurrentUser.CreateSubKey(Run);
            key.SetValue(prefix + name, value, RegistryValueKind.String);
        }
        public void Delete(string name)
        {
            using var key = Registry.CurrentUser.OpenSubKey(Run, writable: true);
            key?.DeleteValue(prefix + name, throwOnMissingValue: false);
        }
    }

    internal sealed class LaunchAgents(string prefix = "") : IStartupEntries
    {
        private readonly string directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            "Library", "LaunchAgents");
        private string FileName(string name) => Path.Combine(directory, prefix + name + ".plist");
        public string? Read(string name)
        {
            try { return File.ReadAllText(FileName(name)); }
            catch (FileNotFoundException) { return null; }
            catch (DirectoryNotFoundException) { return null; }
        }
        public void Write(string name, string value)
        {
            Directory.CreateDirectory(directory);
            var target = FileName(name);
            var temp = target + ".new";
            try { File.WriteAllText(temp, value); File.Move(temp, target, overwrite: true); }
            finally { File.Delete(temp); }
        }
        public void Delete(string name) { if (Directory.Exists(directory)) { File.Delete(FileName(name)); File.Delete(FileName(name) + ".new"); } }
    }
}
