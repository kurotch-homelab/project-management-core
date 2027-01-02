using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace ProjectManagement.Agent.Sync;

// The child is a trusted host that waits for the start byte before launching a CLI.
// This closes the race between Process.Start and assignment to a Windows job.
public sealed class ReportProcessGroup : IDisposable
{
    readonly Process host;
    SafeFileHandle? job;
    int disposed;
    public static bool InHost { get; private set; }
    [DllImport("kernel32.dll", SetLastError = true)] static extern SafeFileHandle CreateJobObjectW(nint attributes, nint name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(SafeFileHandle job, int type, ref ExtendedLimits info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeProcessHandle process);
    [DllImport("libc", SetLastError = true)] static extern int setpgid(int pid, int group);
    [DllImport("libc", SetLastError = true)] static extern int kill(int pid, int signal);
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits
    {
        public long ProcessTime, JobTime; public uint Flags; public nuint Minimum, Maximum;
        public uint MaxProcesses; public nuint Affinity; public uint Priority, Schedule;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits
    {
        public BasicLimits Basic; public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public nuint ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    public ReportProcessGroup(Process host)
    {
        this.host = host;
        if (OperatingSystem.IsWindows())
        {
            job = CreateJobObjectW(0, 0);
            var limits = new ExtendedLimits { Basic = new BasicLimits { Flags = 0x2000 } }; // KILL_ON_JOB_CLOSE
            if (job.IsInvalid || !SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf<ExtendedLimits>()) ||
                !AssignProcessToJobObject(job, host.SafeHandle))
            {
                job.Dispose(); if (!host.HasExited) host.Kill(true); throw new IOException("Cannot contain the report process.");
            }
        }
        else if (!OperatingSystem.IsMacOS()) throw new PlatformNotSupportedException();
    }
    [DllImport("libc")] static extern int getppid();
    // Called first in the dedicated host, before it creates a descendant.
    public static bool StartHost()
    {
        if (OperatingSystem.IsMacOS())
        {
            int owner = getppid();
            if (owner <= 1 || setpgid(0, 0) != 0) return false;
            _ = Task.Run(async () => { while (getppid() == owner) await Task.Delay(100); kill(-Environment.ProcessId, 9); });
        }
        return InHost = Console.OpenStandardInput(1).ReadByte() == 1;
    }
    public void Dispose()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        job?.Dispose();
        if (OperatingSystem.IsMacOS()) kill(-host.Id, 9);
        if (!host.HasExited) host.Kill(entireProcessTree: true);
    }
}
