using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Platform;
using ProjectManagement.Agent.Sync;

namespace ProjectManagement.Agent.Desktop;

// UI operations and their continuations run on the dispatcher. Only collection and
// selection share the file gate; revocation cancels a read before waiting for it.
internal sealed class Resident(DeviceSync sync, ApprovedInput input, ILoginModeStartup startup) : IAsyncDisposable
{
    private readonly CancellationTokenSource lifetime = new();
    private readonly SemaphoreSlim reading = new(1);
    private readonly HashSet<Task> active = [];
    private readonly Dictionary<string, string> warnings = [];
    private CancellationTokenSource? collecting;
    private bool ticking;
    private bool closing;
    internal bool Removing { get; private set; }
    internal bool ChangingLogin { get; private set; }

    internal SyncSnapshot Snapshot => sync.Snapshot;
    internal bool Selected => input.HasSelection;
    internal bool RemovalPending => input.RemovalPending;
    internal bool CanRemove => Selected || RemovalPending || warnings.ContainsKey(nameof(SelectAsync));
    internal LoginMode? NextLogin { get; private set; }
    internal string Message => string.Join("\n", warnings.Values.Distinct());
    internal event Action? Changed;

    internal Task InitializeAsync() => Task.WhenAll(
        Run(nameof(SelectAsync), input.RestoreAsync, "入力元の許可を復元できません。入力元を選び直してください。"),
        RefreshLoginAsync());

    internal Task RefreshLoginAsync() => Run(nameof(RefreshLoginAsync), async token =>
    {
        NextLogin = null;
        NextLogin = await startup.GetModeAsync(token);
    }, "ログイン時起動を取得できません。再確認してください。");

    internal async Task SetLoginAsync(bool enabled)
    {
        if (ChangingLogin || closing) return;
        ChangingLogin = true;
        try
        {
            await Run(nameof(SetLoginAsync), token => startup.SetEnabledAsync(enabled, token).AsTask(),
                "ログイン時起動を変更できませんでした。設定を確認して再試行してください。");
            await RefreshLoginAsync();
        }
        finally { ChangingLogin = false; Notify(); }
    }

    internal Task CommandAsync(AgentCommand command) => Run(command.ToString(),
        token => sync.ExecuteAsync(command, token).AsTask(), "同期の操作を完了できません。状態と資格情報の保管先を確認してください。");

    internal async Task SelectAsync(string? path)
    {
        if (closing || Removing || (path != null && RemovalPending)) return;
        if (path == null)
        {
            Removing = true;
            input.RequestRemoval();
            collecting?.Cancel();
            Notify();
        }
        try
        {
            await Run(nameof(SelectAsync), async token =>
            {
                // Finish an accepted revocation even if the user exits while waiting for a selection.
                await reading.WaitAsync(path == null ? CancellationToken.None : token);
                try
                {
                    if (path == null) await input.RemoveAsync();
                    else await input.SelectAsync(path, token);
                    warnings.Remove(nameof(CollectAsync));
                }
                finally { reading.Release(); }
            }, path == null ? "入力元の許可解除が未完了です。削除を再試行してください。" : "入力元の許可を保存できませんでした。");
        }
        finally { if (path == null) Removing = false; Notify(); }
    }

    private async Task CollectAsync(CancellationToken token)
    {
        await reading.WaitAsync(token);
        try
        {
            if (!Selected) return;
            using var read = CancellationTokenSource.CreateLinkedTokenSource(token);
            collecting = read;
            try { await sync.CollectAsync(ApprovedInput.Slot, read.Token); }
            catch (OperationCanceledException) when (read.IsCancellationRequested) { }
            finally { collecting = null; }
        }
        finally { reading.Release(); }
    }

    internal async Task TickAsync()
    {
        if (ticking || closing || Snapshot.Phase is not (SyncPhase.Running or SyncPhase.WaitingToRetry)) return;
        ticking = true;
        try
        {
            if (Selected) await Run(nameof(CollectAsync), CollectAsync, "入力元を読み取れません。アクセス権を確認してください。");
            await Run(nameof(DeviceSync.SendAsync), token => sync.SendAsync(token), "送信できません。資格情報の保管先を確認してください。");
        }
        finally { ticking = false; }
    }

    private void Notify() { if (!closing) Changed?.Invoke(); }

    private async Task Run(string scope, Func<CancellationToken, Task> action, string failure)
    {
        if (closing) return;
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        active.Add(done.Task);
        try
        {
            var operation = action(lifetime.Token);
            Notify();
            await operation;
            warnings.Remove(scope);
        }
        catch (OperationCanceledException) when (closing) { }
        catch (RegistrationUnavailableException) { warnings[scope] = "登録方式は未設定です。端末登録はローカル試験モードで確認できます。"; }
        catch (UnpersistedRemovalException)
        {
            warnings[scope] = "許可解除を保存できませんでした。終了すると以前の許可が復元される場合があります。終了前に削除を再試行してください。";
        }
        catch (LegacySelectionException)
        {
            warnings[scope] = "旧Windows識別子の入力を保留しました。未収集の行だけを含む新しい入力元を選んでください。";
        }
        catch (InvalidDataException) when (scope is nameof(SelectAsync) or nameof(CollectAsync))
        {
            warnings[scope] = "入力元を確認し、使用するファイルを選び直してください。";
        }
        catch (Exception) { warnings[scope] = failure; }
        finally { active.Remove(done.Task); done.SetResult(); Notify(); }
    }

    public async ValueTask DisposeAsync()
    {
        closing = true;
        lifetime.Cancel();
        await Task.WhenAll(active);
        await sync.DisposeAsync();
        // If the marker cannot be removed, the next session keeps collection blocked.
        try { input.EndSession(); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        lifetime.Dispose();
        reading.Dispose();
    }
}

internal sealed class RegistrationUnavailableException : Exception { }
