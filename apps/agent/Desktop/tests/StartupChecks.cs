using System.Xml.Linq;
using ProjectManagement.Agent.Platform;

namespace DesktopChecks;

internal static class StartupChecks
{
    private sealed class Entries : IStartupEntries
    {
        public readonly Dictionary<string, string> Values = [];
        public bool FailWrite, FailDelete;
        public string? Read(string name) => Values.GetValueOrDefault(name);
        public void Write(string name, string value)
        {
            if (FailWrite) throw new IOException();
            Values[name] = value;
        }
        public void Delete(string name)
        {
            if (FailDelete) throw new IOException();
            Values.Remove(name);
        }
    }

    internal static async Task RunAsync()
    {
        foreach (var windows in new[] { true, false })
        {
            const string primary = "org.projectmanagement.agent", legacy = primary + ".demo";
            var exe = windows ? @"C:\Sample App\agent.exe" : "/sample app/agent";
            var store = new Entries();
            var normal = new LoginStartup(exe, false, windows, store);
            var demo = new LoginStartup(exe, true, windows, store);
            async Task Expect(LoginMode expected)
            {
                if (await normal.GetModeAsync(default) != expected || await demo.GetModeAsync(default) != expected ||
                    await normal.IsEnabledAsync(default) != (expected == LoginMode.Normal) ||
                    await demo.IsEnabledAsync(default) != (expected == LoginMode.Demo))
                    throw new InvalidOperationException("Inconsistent next login mode.");
            }
            async Task Set(LoginStartup profile, bool enabled, bool shouldFail = false)
            {
                try { await profile.SetEnabledAsync(enabled, default); }
                catch (IOException) when (shouldFail) { return; }
                if (shouldFail) throw new InvalidOperationException("Expected storage failure.");
            }

            await Expect(LoginMode.Off);
            await Set(normal, true);
            await Expect(LoginMode.Normal);
            await Set(demo, true);
            await Expect(LoginMode.Demo);
            if (!store.Values.Keys.SequenceEqual([primary])) throw new InvalidOperationException("Expected a single startup entry.");
            var actual = store.Values[primary];
            if (windows ? actual != $"\"{exe}\" --background --demo" :
                !XElement.Parse(actual).Descendants("array").Single().Elements("string").Select(x => x.Value)
                    .SequenceEqual([exe, "--background", "--demo"]))
                throw new InvalidOperationException("Written launch arguments disagree with displayed mode.");
            await Set(normal, false); // Disabling the inactive profile leaves the selected mode alone.
            await Expect(LoginMode.Demo);
            store.FailWrite = true;
            await Set(normal, true, shouldFail: true);
            await Expect(LoginMode.Demo);
            store.FailWrite = false;
            await Set(demo, false);
            await Expect(LoginMode.Off);

            // Old releases used a distinct label/name for the demo launch arguments.
            var oldDemo = windows ? $"\"{exe}\" --background --demo" : $"""
                <?xml version="1.0" encoding="utf-8"?>
                <plist version="1.0">
                  <dict>
                    <key>Label</key><string>{legacy}</string>
                    <key>ProgramArguments</key><array><string>{exe}</string><string>--background</string><string>--demo</string></array>
                    <key>RunAtLoad</key><true />
                  </dict>
                </plist>
                """;
            store.Values[legacy] = oldDemo;
            await Expect(LoginMode.Demo);
            await Set(normal, true);
            await Expect(LoginMode.Normal);
            if (store.Values.Count != 1) throw new InvalidOperationException("Legacy switch duplicated the registration.");

            store.Values[primary] = windows ? $"\"{exe}\" --background" :
                store.Values[legacy].Replace(legacy, primary, StringComparison.Ordinal);
            store.Values[legacy] = oldDemo;
            await Expect(LoginMode.Conflict);
            store.FailDelete = true;
            await Set(demo, true, shouldFail: true);
            await Expect(LoginMode.Conflict);
            store.FailDelete = false;
            store.FailWrite = true;
            await Set(demo, true, shouldFail: true);
            await Expect(LoginMode.Normal);
            store.FailWrite = false;
            await Set(demo, true);
            await Expect(LoginMode.Demo);
            store.Values[primary] = "unknown";
            await Expect(LoginMode.Invalid);
            await Set(normal, true);
            await Expect(LoginMode.Normal);
            await Set(normal, false);
            await Expect(LoginMode.Off);
        }
    }
}
