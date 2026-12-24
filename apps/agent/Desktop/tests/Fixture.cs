using System.Text;
using Microsoft.Win32.SafeHandles;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Desktop;
using DesktopProgram = ProjectManagement.Agent.Desktop.Program;

namespace DesktopChecks;

internal sealed class FakePlatform : IDeviceCredentialStore, IWebLauncher, ILoginStartup
{
    private readonly Dictionary<string, string> vault = [];
    internal bool FailSave, Login;
    internal int WebOpens;
    public ValueTask<string?> ReadAsync(string key, CancellationToken token) => ValueTask.FromResult(vault.GetValueOrDefault(key));
    public ValueTask SaveAsync(string key, string value, CancellationToken token)
    {
        if (FailSave) throw new IOException("Synthetic storage failure.");
        vault[key] = value;
        return ValueTask.CompletedTask;
    }
    public ValueTask DeleteAsync(string key, CancellationToken token) { vault.Remove(key); return ValueTask.CompletedTask; }
    public ValueTask OpenAsync(CancellationToken token) { WebOpens++; return ValueTask.CompletedTask; }
    public ValueTask<bool> IsEnabledAsync(CancellationToken token) => ValueTask.FromResult(Login);
    public ValueTask SetEnabledAsync(bool enabled, CancellationToken token) { Login = enabled; return ValueTask.CompletedTask; }
}

internal sealed class Fixture : IDisposable
{
    private readonly DirectoryInfo root = Directory.CreateTempSubdirectory("agent-desktop-");
    internal string FileName => Path.Combine(root.FullName, "private-sample.activity");
    internal string Queue => Path.Combine(root.FullName, "outbox");
    internal readonly FakePlatform Platform = new();
    internal int Handles;
    internal bool Denied;
    internal string Generation = "mock-generation-one";
    private readonly HttpClient client;

    internal Fixture(Uri endpoint)
    {
        client = DesktopProgram.LocalClient(endpoint);
        File.WriteAllText(FileName, "2025-12-01T01:00:00Z\n2025-12-01T02:00:00Z\n2025-12-01T03:00:00Z\n", Encoding.ASCII);
    }

    private string Identify(SafeFileHandle handle)
    {
        if (handle.IsInvalid || handle.IsClosed) throw new InvalidOperationException("Expected an open input handle.");
        Handles++;
        if (Denied) throw new UnauthorizedAccessException(FileName);
        return Generation;
    }

    internal Task<Resident> OpenAsync(bool demo = true) => DesktopProgram.ConnectAsync(
        demo ? Queue : Path.Combine(root.FullName, "regular"), demo, client, Platform, Identify, Platform, Platform);

    public void Dispose() { client.Dispose(); root.Delete(recursive: true); }
}
