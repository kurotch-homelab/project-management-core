using System.Diagnostics;
using System.IO.Pipes;
using Microsoft.Win32;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Desktop;
using ProjectManagement.Agent.Platform;
using ProjectManagement.Agent.Sync;

namespace DesktopChecks;

internal static partial class Program
{
    static ProcessStartInfo Self(params string[] args)
    {
        var start = new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = false, CreateNoWindow = true };
        if (Path.GetFileNameWithoutExtension(start.FileName) == "dotnet") start.ArgumentList.Add(typeof(Program).Assembly.Location);
        foreach (var arg in args) start.ArgumentList.Add(arg);
        return start;
    }

    static async Task ToolParent(string operation, string dir)
    {
        Environment.SetEnvironmentVariable("PATH", dir + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH"));
        var cli = operation.EndsWith("codex") ? "codex" : "claude";
        if (operation.StartsWith("auth-") || operation.StartsWith("help-") || operation.StartsWith("features-"))
            await ReportCli.Inspect(cli, dir, operation.Split('-')[0], default);
        else if (operation.StartsWith("generate"))
        {
            var start = Self("--report-host", cli, "");
            await new StdinReportWriter(cli, start.FileName, start.ArgumentList.ToArray(), () => Directory.CreateDirectory(Path.Combine(dir, "scratch"))).Write("Example report", 4000, default);
        }
        else if (operation == "git-origin") ActivityCollector.WorkspaceName(dir);
        else await ReportMaterials.Git(dir, operation switch {
            "git-email" => ["config", "--get", "user.email"],
            "git-head" => ["rev-parse", "HEAD"],
            "git-refs" => ["for-each-ref", "--format=%(objectname)", "refs/heads"],
            "git-log" => ["log", "--branches", "HEAD", "--no-show-signature", "--since=2026-01-01T00:00:00Z", "--format=%H%x00%ae%x00%at%x00%s%x00"],
            _ => throw new ArgumentException(nameof(operation))
        }, default);
    }

    static async Task ToolLifetimes(string dir)
    {
        foreach (var f in Directory.GetFiles(Path.Combine(AppContext.BaseDirectory, "fixture"))) File.Copy(f, Path.Combine(dir, Path.GetFileName(f)));
        var ext = OperatingSystem.IsWindows() ? ".exe" : "";
        foreach (var tool in new[] { "claude", "codex", "git" })
        {
            var dest = Path.Combine(dir, tool + ext);
            File.Copy(Path.Combine(dir, "Tool" + ext), dest);
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(dest, UnixFileMode.UserRead | UnixFileMode.UserExecute);
        }
        Directory.CreateDirectory(Path.Combine(dir, ".git"));
        foreach (var operation in new[] { "auth-claude", "auth-codex", "help-claude", "help-codex", "features-codex", "generate-claude", "generate-codex", "git-origin", "git-email", "git-head", "git-refs", "git-log" })
        {
            var channel = TestChannel();
            File.WriteAllText(Path.Combine(dir, "channel"), channel);
            using var server = new NamedPipeServerStream(channel, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
            using var parent = Process.Start(Self("--lifetime-parent", operation, dir))!;
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            try
            {
                await server.WaitForConnectionAsync(timeout.Token);
                byte[] ids = new byte[12]; await server.ReadExactlyAsync(ids, timeout.Token);
                using var tool = Process.GetProcessById(BitConverter.ToInt32(ids, 0));
                using var leaf = Process.GetProcessById(BitConverter.ToInt32(ids, 4));
                using var supervisor = Process.GetProcessById(BitConverter.ToInt32(ids, 8));
                parent.Kill(false);
                await Task.WhenAll(parent.WaitForExitAsync(), supervisor.WaitForExitAsync(), tool.WaitForExitAsync(), leaf.WaitForExitAsync()).WaitAsync(TimeSpan.FromSeconds(15));
            }
            finally { if (!parent.HasExited) parent.Kill(true); }
        }
    }

    static async Task OutputLimits(string dir)
    {
        var oldPath = Environment.GetEnvironmentVariable("PATH");
        try
        {
            Environment.SetEnvironmentVariable("PATH", dir + Path.PathSeparator + oldPath);
            foreach (var stream in new[] { "stdout", "stderr" })
            {
                File.WriteAllText(Path.Combine(dir, "output"), stream);
                var result = await OwnedProcess.RunTool("git", ["rev-parse", "HEAD"], dir, 4, 1024, default);
                Check(result.Exit != 0 && result.Output.Length < 1024 && result.Error.Length < 1024, "Reject excessive " + stream);
            }
        }
        finally { Environment.SetEnvironmentVariable("PATH", oldPath); File.Delete(Path.Combine(dir, "output")); }
    }

    static async Task TestResident(string root, string channel)
    {
        using (AgentStorage.Lock(root))
        using (var pipe = new NamedPipeServerStream(channel, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly))
        {
            Console.WriteLine("ready");
            await pipe.WaitForConnectionAsync();
            Check(pipe.ReadByte() == UserDataRemoval.Quit, "Stop requested");
        }
        await Task.Delay(200); // Handles may close before the resident process exits.
    }

    sealed class MainService : IMainAppService
    {
        public int Status { get; private set; }
        public void Set(bool value) => Status = value ? 1 : 0;
    }

    static async Task NativeLoginItem()
    {
        var root = Directory.CreateTempSubdirectory("agent-login-item-");
        var legacy = new LoginStartup.LaunchAgents("Example." + Guid.NewGuid().ToString("N"));
        var service = new MainAppService();
        try
        {
            Check(service.Status == 0, "Fresh fixture bundle has no login registration");
            var old = new LoginStartup(Environment.ProcessPath!, false, false, legacy);
            await old.SetEnabledAsync(true, default);
            var login = new MacLogin(false, service, legacy, root.FullName);
            Check(service.Status is 1 or 2 && legacy.Read(AgentStorage.LoginId) == null, "The bundle registered before its legacy plist was removed");
            await login.SetEnabledAsync(false, default);
            Check(service.Status is not (1 or 2), "The bundle login registration was removed");
        }
        finally { service.Set(false); LoginStartup.RemoveEntries(legacy); root.Delete(true); }
    }

    static async Task LifecycleChecks()
    {
        var temp = Directory.CreateTempSubdirectory("agent-lifecycle-");
        var root = temp.CreateSubdirectory("state").FullName;
        var id = "Example." + Guid.NewGuid().ToString("N");
        var store = CredentialStore.Create(id);
        var neighbor = CredentialStore.Create(id + ".other");
        var entries = OperatingSystem.IsWindows() ? (IStartupEntries)new LoginStartup.RunEntries(id) : new LoginStartup.LaunchAgents(id);
        string[] StartupNames()
        {
            if (OperatingSystem.IsWindows())
            {
                using var run = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run");
                return (run?.GetValueNames() ?? []).Order().ToArray();
            }
            var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Library", "LaunchAgents");
            return Directory.Exists(dir) ? Directory.GetFiles(dir).Order().ToArray() : [];
        }
        var before = StartupNames();
        try
        {
            var normal = new LoginStartup("example", false, OperatingSystem.IsWindows(), entries);
            await normal.SetEnabledAsync(true, default);
            Check(StartupNames().Except(before).Count() == 1, "Only one startup registration added");
            if (!OperatingSystem.IsWindows())
            {
                var service = new MainService();
                var migrated = new MacLogin(false, service, entries, root);
                Check(await migrated.IsEnabledAsync(default) && StartupNames().SequenceEqual(before), "Legacy login item migrated");
            }
            await store.SaveAsync("pair-example", "example", default);
            await store.SaveAsync("repo-example", "sample", default);
            await neighbor.SaveAsync("sentinel", "unchanged", default);
            foreach (var demo in new[] { false, true }) Directory.CreateDirectory(AgentStorage.Profile(root, demo));
            File.WriteAllText(Path.Combine(root, "installer-sentinel"), "keep");
            var channel = TestChannel();
            var lease = AgentStorage.Lock(root);
            using var pipe = new NamedPipeServerStream(channel, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
            var resident = Task.Run(async () => {
                using (lease) { await pipe.WaitForConnectionAsync(); Check(pipe.ReadByte() == UserDataRemoval.Quit, "Resident drains first"); }
            });
            void Remove(string path) { LoginStartup.RemoveEntries(entries); store.DeleteAll(); AgentStorage.RemoveProfiles(path); }
            await Task.Run(() => UserDataRemoval.Uninstall(root, channel, Remove)).WaitAsync(TimeSpan.FromSeconds(12));
            await resident;
            Check(StartupNames().SequenceEqual(before) && Directory.GetFileSystemEntries(root).Select(Path.GetFileName).SequenceEqual(["installer-sentinel"]), "Only owned startup and data removed");
            Check(await store.ReadAsync("pair-example", default) == null && await store.ReadAsync("repo-example", default) == null && await neighbor.ReadAsync("sentinel", default) == "unchanged", "Only this app's credentials removed");
            // A credential left without a database must also be removable on reinstall.
            await store.SaveAsync("orphan", "example", default); UserDataRemoval.Uninstall(root, channel, Remove);
            Check(await store.ReadAsync("orphan", default) == null, "Remove orphan without a profile");
            if (OperatingSystem.IsWindows())
            {
                var marker = AgentStorage.Profile(root, false);
                Directory.CreateDirectory(marker);
                await store.SaveAsync("orphan", "example", default);
                await normal.SetEnabledAsync(true, default);
                var start = Self("--test-resident", root, id); start.RedirectStandardOutput = true;
                using var running = Process.Start(start)!;
                try
                {
                    Check(await running.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)) == "ready", "Resident has the lease");
                    foreach (var hook in new[] { "--veloapp-obsolete", "--veloapp-updated", "--veloapp-uninstall" })
                    {
                        using var child = Process.Start(Self("--installer-hook", hook, root, id))!;
                        await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(12));
                        bool retained = hook != "--veloapp-uninstall";
                        Check(child.ExitCode == 0 && Directory.Exists(marker) == retained &&
                            (await store.ReadAsync("orphan", default) != null) == retained && await normal.IsEnabledAsync(default) == retained &&
                            running.HasExited != retained, "Resident and all resources agree with the actual installer hook: " + hook);
                    }
                }
                finally { if (!running.HasExited) running.Kill(true); }
            }
            var tools = temp.CreateSubdirectory("tools").FullName;
            await ToolLifetimes(tools); await OutputLimits(tools);
            Console.WriteLine("Lifecycle checks passed: OS resources, resident stop, hooks and twelve process trees.");
        }
        finally { LoginStartup.RemoveEntries(entries); store.DeleteAll(); neighbor.DeleteAll(); temp.Delete(true); }
    }
}
