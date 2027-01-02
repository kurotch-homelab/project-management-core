using System.Diagnostics;
using System.Reflection;
using System.Text;
using System.Text.Json;

namespace ProjectManagement.Agent.Sync;

// A trusted copy of the app joins its job/process group before it may spawn a tool.
// Arguments for that tool travel through stdin. Only its bounded output returns.
public static class OwnedProcess
{
    public sealed record Result(int Exit, string Output, string Error);
    sealed record Request(string Operation, string[] Args, int Seconds, int Limit);
    const int MaxOutput = 8_000_000;
    public const string HostArgument = "--owned-command";

    public static Task<Result> RunTool(string operation, string[] args, string directory, int seconds, int limit, CancellationToken token)
    {
        var host = new ProcessStartInfo(Environment.ProcessPath!) { WorkingDirectory = directory };
        if (Path.GetFileNameWithoutExtension(host.FileName).Equals("dotnet", StringComparison.OrdinalIgnoreCase))
            host.ArgumentList.Add(Assembly.GetEntryAssembly()!.Location);
        host.ArgumentList.Add(HostArgument);
        return RunHost(host, JsonSerializer.Serialize(new Request(operation, args, seconds, limit)), seconds, limit, token);
    }

    public static Task<Result> RunInHost(ProcessStartInfo tool, int seconds, int limit, CancellationToken token,
        string input = "", Action<string>? line = null) => ReportProcessGroup.InHost
        ? Exchange(tool, false, input, seconds, limit, token, line) : throw new InvalidOperationException();

    public static Task<Result> RunHost(ProcessStartInfo host, string input, int seconds, int limit, CancellationToken token)
        => Exchange(host, true, input, seconds, limit, token, null);

    public static async Task<int> Serve(Func<string, string[], ProcessStartInfo?>? probe = null)
    {
        if (!ReportProcessGroup.StartHost()) return 1;
        Console.InputEncoding = Console.OutputEncoding = new UTF8Encoding(false);
        var json = await Read(Console.In, 128_000, default, null);
        var request = JsonSerializer.Deserialize<Request>(json) ?? throw new InvalidDataException();
        ProcessStartInfo? tool;
        if (request.Operation == "git")
        {
            if (!GitArgs(request.Args)) return 127;
            tool = new ProcessStartInfo("git");
            foreach (var arg in request.Args) tool.ArgumentList.Add(arg);
        }
        else tool = probe?.Invoke(request.Operation, request.Args);
        if (tool == null) return 127;
        try
        {
            var result = await RunInHost(tool, request.Seconds, request.Limit, default);
            await Console.Out.WriteAsync(result.Output);
            await Console.Error.WriteAsync(result.Error);
            return result.Exit;
        }
        catch (Exception e) when (e is IOException or InvalidDataException or System.ComponentModel.Win32Exception or OperationCanceledException) { return 127; }
    }

    static bool GitArgs(string[] args) => args is ["config", "--local", "--get", "remote.origin.url"]
        or ["config", "--get", "user.email"] or ["rev-parse", "HEAD"]
        or ["for-each-ref", "--format=%(objectname)", "refs/heads"]
        || args is ["log", "--branches", "HEAD", "--no-show-signature", var since, "--format=%H%x00%ae%x00%at%x00%s%x00"]
            && since.StartsWith("--since=", StringComparison.Ordinal) && DateTimeOffset.TryParse(since[8..], out _);

    static async Task<Result> Exchange(ProcessStartInfo start, bool supervise, string input, int seconds, int limit,
        CancellationToken token, Action<string>? line)
    {
        if (seconds is <= 0 or > 900 || limit is <= 0 or > MaxOutput) throw new ArgumentOutOfRangeException();
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(seconds));
        var ct = deadline.Token;
        ct.ThrowIfCancellationRequested();
        start.UseShellExecute = false;
        start.CreateNoWindow = start.RedirectStandardInput = start.RedirectStandardOutput = start.RedirectStandardError = true;
        start.StandardInputEncoding = new UTF8Encoding(false);
        start.StandardOutputEncoding = start.StandardErrorEncoding = Encoding.UTF8;
        using var child = Process.Start(start) ?? throw new IOException();
        using var group = supervise ? new ReportProcessGroup(child) : null;
        void Stop()
        {
            if (group != null) group.Dispose();
            else if (!child.HasExited)
            {
                try { child.Kill(true); }
                catch (InvalidOperationException) when (child.HasExited) { }
            }
        }
        using var cancel = ct.Register(Stop);
        async Task Send()
        {
            try
            {
                if (supervise) await child.StandardInput.BaseStream.WriteAsync(new byte[] { 1 }, ct).ConfigureAwait(false);
                await child.StandardInput.WriteAsync(input.AsMemory(), ct).ConfigureAwait(false);
            }
            catch (IOException) when (child.HasExited) { }
            finally { child.StandardInput.Close(); }
        }
        async Task<string> Drain(StreamReader stream, int maximum, Action<string>? callback)
        {
            try { return await Read(stream, maximum, ct, callback).ConfigureAwait(false); }
            catch { Stop(); throw; }
        }
        try
        {
            var output = Drain(child.StandardOutput, limit, line);
            var error = Drain(child.StandardError, Math.Min(limit, 256_000), null);
            await Task.WhenAll(output, error, Send(), child.WaitForExitAsync(ct)).ConfigureAwait(false);
            ct.ThrowIfCancellationRequested();
            return new(child.ExitCode, await output.ConfigureAwait(false), await error.ConfigureAwait(false));
        }
        finally { Stop(); await child.WaitForExitAsync().ConfigureAwait(false); }
    }

    static async Task<string> Read(TextReader reader, int limit, CancellationToken token, Action<string>? line)
    {
        char[] buffer = new char[4096];
        var text = new StringBuilder();
        int total = 0, count;
        while ((count = await reader.ReadAsync(buffer.AsMemory(), token).ConfigureAwait(false)) != 0)
        {
            total += count;
            if (total > limit) throw new InvalidDataException("Command output exceeded its limit.");
            if (line == null) { text.Append(buffer, 0, count); continue; }
            for (int i = 0; i < count; i++)
            {
                if (buffer[i] == '\n') { if (text.Length > 0) line(text.ToString().TrimEnd('\r')); text.Clear(); }
                else text.Append(buffer[i]);
            }
        }
        if (line != null && text.Length > 0) line(text.ToString());
        return line == null ? text.ToString() : "";
    }
}
