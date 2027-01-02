using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;

var mode = Path.Combine(AppContext.BaseDirectory, "output");
if (File.Exists(mode))
{
    if (File.ReadAllText(mode) == "stdout") Console.Write(new string('x', 16000));
    else Console.Error.Write(new string('x', 16000));
    return;
}
if (args is not ["--leaf"])
{
    using var child = Process.Start(new ProcessStartInfo(Environment.ProcessPath!) { ArgumentList = { "--leaf" }, UseShellExecute = false, CreateNoWindow = true })!;
    using var pipe = new NamedPipeClientStream(".", File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "channel")), PipeDirection.Out);
    await pipe.ConnectAsync(5000);
    await pipe.WriteAsync(BitConverter.GetBytes(Environment.ProcessId));
    await pipe.WriteAsync(BitConverter.GetBytes(child.Id));
    await pipe.WriteAsync(BitConverter.GetBytes(ParentId()));
}
await Task.Delay(Timeout.Infinite);

static int ParentId()
{
    if (!OperatingSystem.IsWindows()) return getppid();
    using var self = Process.GetCurrentProcess();
    var info = new nint[6];
    if (NtQueryInformationProcess(self.Handle, 0, info, info.Length * IntPtr.Size, out _) != 0)
        throw new IOException();
    return (int)info[5];
}

[DllImport("libc")] static extern int getppid();
[DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(nint process, int infoClass, [Out] nint[] info, int size, out int required);
