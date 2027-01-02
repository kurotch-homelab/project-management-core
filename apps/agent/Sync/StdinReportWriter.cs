using System.Diagnostics;
using System.Text;

namespace ProjectManagement.Agent.Sync;

// The caller supplies fixed arguments from a verified provider adapter. Neither
// server responses nor session text can select the executable or its arguments.
public sealed class StdinReportWriter(string provider, string executable, IReadOnlyList<string> arguments, Func<DirectoryInfo>? createScratch = null) : IReportWriter
{
    public string Provider => provider;
    public async Task<string> Write(string prompt, int maxOutput, CancellationToken token)
    {
        var dir = createScratch?.Invoke() ?? ProjectManagement.Agent.Contracts.AgentStorage.CreateScratch();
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
            var result = await OwnedProcess.RunHost(options, prompt, 600, maxOutput, token);
            if (result.Exit != 0) throw new ReportError(result.Exit switch { 20 => "notInstalled", 21 => "notSignedIn", 22 => "limitReached", _ => "failed" });
            return result.Output.Trim();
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
