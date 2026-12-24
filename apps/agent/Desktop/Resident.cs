using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Sync;

namespace ProjectManagement.Agent.Desktop;

// All UI entry points run on the Avalonia dispatcher. A network request may be interrupted
// by Stop or Quit, while changes to consent wait for the current file read to finish.
internal sealed class Resident : IAsyncDisposable
{
    private readonly DeviceSync sync;
    private readonly ApprovedInput input;
    private readonly ILoginStartup startup;
    private readonly CancellationTokenSource lifetime = new();
    private readonly SemaphoreSlim reading = new(1);
    private readonly HashSet<Task> active = [];
    private bool ticking;
    private bool closing;

    internal Resident(DeviceSync sync, ApprovedInput input, ILoginStartup startup)
        => (this.sync, this.input, this.startup) = (sync, input, startup);

    internal SyncSnapshot Snapshot => sync.Snapshot;
    internal bool Selected => input.HasSelection;
    internal bool LoginEnabled { get; private set; }
    internal string Message { get; private set; } = "";
    internal event Action? Changed;

    internal Task InitializeAsync() => Run(async token =>
    {
        await input.RestoreAsync(token);
        LoginEnabled = await startup.IsEnabledAsync(token);
    });

    internal Task CommandAsync(AgentCommand command) => Run(token => sync.ExecuteAsync(command, token).AsTask());
    internal Task SetLoginAsync(bool enabled) => Run(async token =>
    {
        await startup.SetEnabledAsync(enabled, token);
        LoginEnabled = await startup.IsEnabledAsync(token);
    });

    internal Task SelectAsync(string? path) => Run(async token =>
    {
        await reading.WaitAsync(token);
        try { await input.SelectAsync(path, token); }
        finally { reading.Release(); }
    });

    internal async Task TickAsync()
    {
        if (ticking || closing || Snapshot.Phase is not (SyncPhase.Running or SyncPhase.WaitingToRetry)) return;
        ticking = true;
        try
        {
            await Run(async token =>
            {
                await reading.WaitAsync(token);
                try { await sync.CollectAsync(ApprovedInput.Slot, token); }
                finally { reading.Release(); }
            }, clearMessage: false);
            await Run(token => sync.SendAsync(token), clearMessage: false);
        }
        finally { ticking = false; }
    }

    private async Task Run(Func<CancellationToken, Task> action, bool clearMessage = true)
    {
        if (closing) return;
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        active.Add(done.Task);
        try
        {
            if (clearMessage) Message = "";
            var operation = action(lifetime.Token);
            Changed?.Invoke();
            await operation;
        }
        catch (OperationCanceledException) when (closing) { }
        catch (RegistrationUnavailableException) { Message = "登録方式は未設定です。端末登録はローカル試験モードで確認できます。"; }
        catch (InvalidDataException) { Message = "入力元を確認し、使用するファイルを選び直してください。"; }
        catch (Exception) { Message = "操作を完了できません。資格情報の保管先、入力元のアクセス権、設定を確認してください。"; }
        finally
        {
            active.Remove(done.Task);
            done.SetResult();
            if (!closing) Changed?.Invoke();
        }
    }

    public async ValueTask DisposeAsync()
    {
        closing = true;
        lifetime.Cancel();
        await Task.WhenAll(active);
        await sync.DisposeAsync();
        lifetime.Dispose();
        reading.Dispose();
    }
}

internal sealed class RegistrationUnavailableException : Exception { }
