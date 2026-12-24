using System.Text;
using Microsoft.Win32.SafeHandles;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Desktop;
using ProjectManagement.Agent.Platform;
using DesktopProgram = ProjectManagement.Agent.Desktop.Program;

namespace DesktopChecks;

internal sealed class FakePlatform : IDeviceCredentialStore, IWebLauncher, ILoginModeStartup
{
    private readonly Dictionary<string, string> vault = [];
    internal bool FailSave, Login;
    internal int WebOpens, SelectionReads, SelectionDeletes;
    internal bool FailSelectionRead, FailDelete, FailLoginRead, FailLoginChange;
    internal TaskCompletionSource? DeleteGate, SelectionSaveGate;
    public ValueTask<LoginMode> GetModeAsync(CancellationToken token) => FailLoginRead
        ? throw new IOException() : ValueTask.FromResult(Login ? LoginMode.Demo : LoginMode.Off);
    public ValueTask<string?> ReadAsync(string key, CancellationToken token)
    {
        if (key.EndsWith("-selection", StringComparison.Ordinal))
        {
            SelectionReads++;
            if (FailSelectionRead) throw new IOException();
        }
        return ValueTask.FromResult(vault.GetValueOrDefault(key));
    }
    public async ValueTask SaveAsync(string key, string value, CancellationToken token)
    {
        if (FailSave) throw new IOException("Synthetic storage failure.");
        if (key.EndsWith("-selection", StringComparison.Ordinal) && SelectionSaveGate != null)
            await SelectionSaveGate.Task; // An OS write already in progress can complete after cancellation.
        vault[key] = value;
    }
    public async ValueTask DeleteAsync(string key, CancellationToken token)
    {
        if (key.EndsWith("-selection", StringComparison.Ordinal)) SelectionDeletes++;
        if (DeleteGate != null) await DeleteGate.Task.WaitAsync(token);
        if (FailDelete) throw new IOException();
        vault.Remove(key);
    }
    public ValueTask OpenAsync(CancellationToken token) { WebOpens++; return ValueTask.CompletedTask; }
    public ValueTask<bool> IsEnabledAsync(CancellationToken token) => ValueTask.FromResult(Login);
    public ValueTask SetEnabledAsync(bool enabled, CancellationToken token) { if (FailLoginChange) throw new IOException(); Login = enabled; return ValueTask.CompletedTask; }
}

internal sealed class Fixture : IDisposable
{
    private readonly DirectoryInfo root = Directory.CreateTempSubdirectory("agent-desktop-");
    internal string FileName => Path.Combine(root.FullName, "private-sample.activity");
    internal string Queue => Path.Combine(root.FullName, "outbox");
    internal readonly FakePlatform Platform = new();
    internal int Handles;
    internal bool Denied;
    internal Action? OnIdentify;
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
        OnIdentify?.Invoke();
        if (Denied) throw new UnauthorizedAccessException(FileName);
        return Generation;
    }

    internal Task<Resident> OpenAsync(bool demo = true, InputSessionMarker? marker = null)
    {
        var folder = demo ? Queue : Path.Combine(root.FullName, "regular");
        return DesktopProgram.ConnectAsync(folder, demo, client, Platform, Identify, Platform, Platform,
            marker ?? new InputSessionMarker(folder));
    }

    public void Dispose() { client.Dispose(); root.Delete(recursive: true); }
}
