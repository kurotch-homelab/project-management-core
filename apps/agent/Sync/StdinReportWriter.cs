using System.Diagnostics;
using System.Text;

namespace ProjectManagement.Agent.Sync;

// The caller supplies fixed arguments from a verified provider adapter. Neither
// server responses nor session text can select the executable or its arguments.
public sealed class StdinReportWriter(string provider, string executable, IReadOnlyList<string> arguments) : IReportWriter
{
    public string Provider => provider;
    public async Task<string> Write(string prompt, int maxOutput, CancellationToken token)
    {
        var dir = Directory.CreateTempSubdirectory("agent-report-");
        try
        {
            var options = new ProcessStartInfo(executable)
            {
                WorkingDirectory = dir.FullName,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardInputEncoding = new UTF8Encoding(false),
                StandardOutputEncoding = Encoding.UTF8
            };
            foreach (var argument in arguments) options.ArgumentList.Add(argument);
            using var child = Process.Start(options) ?? throw new IOException();
            using var group = new ReportProcessGroup(child);
            try
            {
                async Task<string> Output()
                {
                    var builder = new StringBuilder(); var buf = new char[4096];
                    for (int n; (n = await child.StandardOutput.ReadAsync(buf, token)) > 0;)
                    {
                        if (builder.Length + n > maxOutput) throw new InvalidDataException(); builder.Append(buf, 0, n);
                    }
                    return builder.ToString().Trim();
                }
                var output = Output();
                var errors = child.StandardError.BaseStream.CopyToAsync(Stream.Null, token);
                await child.StandardInput.BaseStream.WriteAsync(new byte[] { 1 }, token);
                await child.StandardInput.WriteAsync(prompt.AsMemory(), token); child.StandardInput.Close();
                var result = await output; await errors; await child.WaitForExitAsync(token);
                if (child.ExitCode != 0) throw new ReportError(child.ExitCode switch { 20 => "notInstalled", 21 => "notSignedIn", 22 => "limitReached", _ => "failed" }); return result;
            }
            finally { group.Dispose(); await child.WaitForExitAsync(); }
        }
        finally
        {
            // Windows releases inherited working-directory handles after job termination.
            for (int attempt = 0; ; attempt++)
            {
                try { dir.Delete(true); break; }
                catch (IOException) when (attempt < 20) { await Task.Delay(50); }
            }
        }
    }
}
