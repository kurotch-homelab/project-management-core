using System.Diagnostics;
using System.Text.Json;
using ProjectManagement.Agent.Sync;

namespace ProjectManagement.Agent.Desktop;

internal sealed record CliState(string Provider, bool Installed, bool SignedIn, string Limitation);
internal static class ReportCli
{
    // Neither currently checked release meets the complete isolation contract.
    public static IReadOnlyList<IReportWriter> VerifiedWriters => [];
    static IEnumerable<string> Directories()
    {
        var user = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var folders = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator).ToList();
        folders.AddRange([Path.Combine(user,".local","bin"),Path.Combine(user,".local","share","mise","shims"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),"npm"),"/opt/homebrew/bin","/usr/local/bin"]);
        return folders.Where(Path.IsPathFullyQualified).Distinct();
    }
    static string? Find(string name) => Directories().SelectMany(dir => (OperatingSystem.IsWindows() ? new[] { ".exe", ".cmd" } : new[] { "" })
        .Select(ext => Path.Combine(dir, name + ext))).FirstOrDefault(File.Exists);
    public static async Task<CliState[]> Probe(CancellationToken token)
    {
        var results = new List<CliState>();
        foreach (var name in new[] { "claude", "codex" })
        {
            var path = Find(name);
            bool signed = false;
            if (path != null)
            {
                try
                {
                    var cmd = new ProcessStartInfo(path)
                    {
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true,
                        WorkingDirectory = Path.GetTempPath()
                    };
                    string[] args = name == "claude" ? ["auth", "status", "--json"] : ["login", "status"];
                    if (path.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase))
                    {
                        if (path.IndexOfAny(['%', '!', '"', '&', '|', '<', '>', '^', '\r', '\n']) >= 0) throw new InvalidDataException();
                        cmd.FileName = Path.Combine(Environment.SystemDirectory, "cmd.exe");
                        cmd.Arguments = "/d /v:off /s /c \"\"" + path + "\" " + string.Join(" ", args) + "\"";
                    }
                    else foreach (var a in args) cmd.ArgumentList.Add(a);
                    using var process = Process.Start(cmd) ?? throw new IOException();
                    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token); timeout.CancelAfter(TimeSpan.FromSeconds(6));
                    try
                    {
                        var output = process.StandardOutput.ReadToEndAsync(timeout.Token);
                        var error = process.StandardError.BaseStream.CopyToAsync(Stream.Null, timeout.Token);
                        await process.WaitForExitAsync(timeout.Token); await error;
                        if (process.ExitCode == 0)
                        {
                            if (name == "claude") { using var json = JsonDocument.Parse(await output); signed = json.RootElement.GetProperty("loggedIn").GetBoolean(); }
                            else signed = true;
                        }
                    }
                    finally { if (!process.HasExited) process.Kill(entireProcessTree: true); }
                }
                catch (Exception ex) when (ex is IOException or InvalidDataException or OperationCanceledException or JsonException or KeyNotFoundException or System.ComponentModel.Win32Exception) { }
            }
            results.Add(new(name, path != null, signed, name == "claude" ? "管理対象フックの停止を確認できません" : "すべてのツールの停止を確認できません"));
        }
        return results.ToArray();
    }
}
