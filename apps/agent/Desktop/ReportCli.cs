using System.Diagnostics;
using System.Text.Json;
using ProjectManagement.Agent.Sync;

namespace ProjectManagement.Agent.Desktop;

internal sealed record CliState(string Provider, bool Installed, bool SignedIn, string Limitation);
internal static class ReportCli
{
    public static IReadOnlyList<IReportWriter> Writers(IEnumerable<CliState> states, string preferred, string model) =>
        states.Where(s => s.SignedIn && s.Limitation == "").OrderByDescending(s => s.Provider == preferred)
            .Select(s => (IReportWriter)new StdinReportWriter(s.Provider, Environment.ProcessPath!, Path.GetFileNameWithoutExtension(Environment.ProcessPath) == "dotnet" ? [typeof(Program).Assembly.Location, "--report-host", s.Provider, model] : ["--report-host", s.Provider, model])).ToArray();
    internal static IEnumerable<string> Directories()
    {
        var user = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var folders = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator).ToList();
        folders.AddRange([Path.Combine(user,".local","bin"),Path.Combine(user,".local","share","mise","shims"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),"npm"),"/opt/homebrew/bin","/usr/local/bin"]);
        return folders.Where(Path.IsPathFullyQualified).Distinct();
    }
    internal static string? Find(string name) => Directories().SelectMany(dir => (OperatingSystem.IsWindows() ? new[] { ".exe", ".cmd" } : new[] { "" })
        .Select(ext => Path.Combine(dir, name + ext))).FirstOrDefault(File.Exists);
    internal static ProcessStartInfo? ProbeCommand(string provider, string[] action)
    {
        if (provider is not ("claude" or "codex") || Find(provider) is not { } path) return null;
        return action switch {
            ["auth"] => ReportCommand.Start(path, provider == "claude" ? ["auth", "status", "--json"] : ["login", "status"]),
            ["help"] => ReportCommand.Start(path, ReportCommand.Arguments(provider, "").Append("--help")),
            ["features"] when provider == "codex" => ReportCommand.Start(path, ["features", "list"]),
            _ => null
        };
    }
    internal static Task<OwnedProcess.Result> Inspect(string provider, string directory, string action, CancellationToken token)
        => OwnedProcess.RunTool(provider, [action], directory, 10, 256_000, token);
    public static async Task<CliState[]> Probe(CancellationToken token)
    {
        var dir = ProjectManagement.Agent.Contracts.AgentStorage.CreateScratch();
        try
        {
            var result = new List<CliState>();
            foreach (var name in new[] { "claude", "codex" })
            {
                var path = Find(name); bool signed = false; string issue = "";
                if (path != null) try
                    {
                        var auth = await Inspect(name, dir.FullName, "auth", token);
                        if (auth.Exit == 0 && name == "claude")
                        {
                            using var status = JsonDocument.Parse(auth.Output); signed = status.RootElement.GetProperty("loggedIn").GetBoolean();
                        }
                        else signed = auth.Exit == 0;
                        var supported = await Inspect(name, dir.FullName, "help", token);
                        if (supported.Exit != 0) issue = "必要な起動オプションに対応していません。";
                        if (name == "codex" && issue == "")
                        {
                            var features = await Inspect(name, dir.FullName, "features", token);
                            var names = features.Output.Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(l => l.Trim().Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault()).ToHashSet();
                            if (features.Exit != 0 || ReportCommand.Disabled.Any(f => !names.Contains(f))) issue = "必要な --disable オプションに対応していません。";
                        }
                    }
                    catch (OperationCanceledException) when (!token.IsCancellationRequested) { issue = "起動確認がタイムアウトしました。"; }
                    catch (Exception e) when (e is IOException or JsonException or KeyNotFoundException or System.ComponentModel.Win32Exception) { issue = "CLI の起動と設定を確認してください。"; }
                result.Add(new(name, path != null, signed, issue));
            }
            return result.ToArray();
        }
        finally { dir.Delete(true); }
    }
}
