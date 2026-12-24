using System.Diagnostics;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Platform;

public sealed class WebLauncher(Uri uri) : IWebLauncher
{
    public ValueTask OpenAsync(CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (!uri.IsAbsoluteUri || (uri.Scheme != "http" && uri.Scheme != "https"))
            throw new InvalidOperationException("Invalid Web address.");
        Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true })?.Dispose();
        return ValueTask.CompletedTask;
    }
}
