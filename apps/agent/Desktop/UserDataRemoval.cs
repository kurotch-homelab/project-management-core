using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Platform;

namespace ProjectManagement.Agent.Desktop;

internal static class UserDataRemoval
{
    internal const string ActivationPipe = "ProjectManagement.Agent.Activate";
    internal const byte Show = 1, Quit = 2;

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out int pid);

    internal static void Remove(string root)
    {
        List<Exception> failures = [];
        void Clean(Action remove)
        {
            try { remove(); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
            { failures.Add(e); }
        }
        Clean(LoginStartup.RemoveAll);
        Clean(() => CredentialStore.Create().DeleteAll());
        Clean(() => AgentStorage.RemoveProfiles(root));
        if (failures.Count != 0) throw new IOException("Some application data could not be removed.", new AggregateException(failures));
    }

    internal static void RemoveEmptyRoot(string root)
    {
        // Velopack may have installed executables and packages here too.
        try { Directory.Delete(root); }
        catch (DirectoryNotFoundException) { }
        catch (IOException) when (Directory.Exists(root) && Directory.EnumerateFileSystemEntries(root).Any()) { }
    }

    static Process? ConnectedResident(NamedPipeClientStream pipe)
    {
        if (!OperatingSystem.IsWindows() || !GetNamedPipeServerProcessId(pipe.SafePipeHandle, out int pid) || pid == Environment.ProcessId)
            return null;
        try { return Process.GetProcessById(pid); }
        catch (ArgumentException) { return null; }
    }

    internal static void Uninstall() => Uninstall(AgentStorage.Root, ActivationPipe, Remove);
    internal static void Uninstall(string root, string pipeName, Action<string> remove)
    {
        var elapsed = Stopwatch.StartNew();
        while (true)
        {
            FileStream lease;
            try { lease = AgentStorage.Lock(root); }
            catch (IOException) when (elapsed.Elapsed < TimeSpan.FromSeconds(8))
            {
                using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.Out, PipeOptions.CurrentUserOnly);
                try
                {
                    pipe.Connect(200);
                    using var resident = ConnectedResident(pipe);
                    pipe.WriteByte(Quit);
                    if (resident != null && !resident.WaitForExit(Math.Max(0, 8000 - (int)elapsed.ElapsedMilliseconds)))
                        throw new IOException("The running application has not stopped.");
                }
                catch (Exception e) when (e is TimeoutException or IOException) { }
                Thread.Sleep(50);
                continue;
            }
            using (lease) remove(root);
            RemoveEmptyRoot(root);
            return;
        }
    }
}
