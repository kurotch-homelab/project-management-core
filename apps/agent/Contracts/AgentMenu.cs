using System.Globalization;

namespace ProjectManagement.Agent.Contracts;

public enum SyncPhase
{
    Unregistered,
    Registering,
    Stopped,
    Running,
    WaitingToRetry,
    CredentialExpired,
    UpdateRequired
}

public enum AgentCommand
{
    RegisterDevice,
    Start,
    Stop,
    Retry,
    ShowStatus,
    OpenWeb
}

public sealed record SyncSnapshot(SyncPhase Phase, long PendingCount, DateTimeOffset? LastSuccessfulSync);
public sealed record MenuAction(AgentCommand Command, string Label, bool Enabled);

/// <summary>同期処理と常駐メニューが共有する表示と操作の可否。OS や通信を呼ばない。</summary>
public static class AgentMenu
{
    public static string StatusText(SyncSnapshot state)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(state.PendingCount);
        var phase = state.Phase switch
        {
            SyncPhase.Unregistered => "端末未登録",
            SyncPhase.Registering => "端末を登録中",
            SyncPhase.Stopped => "同期停止中",
            SyncPhase.Running => "同期中",
            SyncPhase.WaitingToRetry => "通信切断・再送待ち",
            SyncPhase.CredentialExpired => "端末の資格情報が失効・再登録が必要",
            SyncPhase.UpdateRequired => "通信版が未対応・更新が必要",
            _ => throw new ArgumentOutOfRangeException(nameof(state))
        };
        var last = state.LastSuccessfulSync?.UtcDateTime.ToString(
            "yyyy-MM-dd HH:mm:ss 'UTC'", CultureInfo.InvariantCulture) ?? "未実施";
        return $"{phase} / {DeviceLabels.Label("pending")} {state.PendingCount} 件 / {DeviceLabels.Label("lastContact")} {last}";
    }

    public static IReadOnlyList<MenuAction> Actions(SyncSnapshot state) =>
    [
        new(AgentCommand.RegisterDevice, state.Phase == SyncPhase.CredentialExpired ? "端末を再登録" : "端末を登録",
            state.Phase is SyncPhase.Unregistered or SyncPhase.CredentialExpired),
        new(AgentCommand.Start, "同期を開始", state.Phase == SyncPhase.Stopped),
        new(AgentCommand.Stop, "同期を停止", state.Phase is SyncPhase.Running or SyncPhase.WaitingToRetry),
        new(AgentCommand.Retry, "未送信を再送", state.Phase == SyncPhase.WaitingToRetry && state.PendingCount > 0),
        new(AgentCommand.ShowStatus, "同期状態を確認", true),
        new(AgentCommand.OpenWeb, "Web を開く", true)
    ];

    /// <summary>操作を受けた直後の状態。登録の完了や受領は同期処理から別途通知する。</summary>
    public static SyncSnapshot ApplyCommand(SyncSnapshot state, AgentCommand command)
    {
        if (!Actions(state).Any(action => action.Command == command && action.Enabled))
            throw new InvalidOperationException($"Disabled command: {command}");

        return command switch
        {
            AgentCommand.RegisterDevice => state with { Phase = SyncPhase.Registering },
            AgentCommand.Start or AgentCommand.Retry => state with { Phase = SyncPhase.Running },
            AgentCommand.Stop => state with { Phase = SyncPhase.Stopped },
            AgentCommand.ShowStatus or AgentCommand.OpenWeb => state,
            _ => throw new ArgumentOutOfRangeException(nameof(command))
        };
    }
}

/// <summary>メニューから同期管理へ渡す操作。同時に届いた操作も実行時の状態で可否を判定する。</summary>
public interface IAgentControl
{
    SyncSnapshot Snapshot { get; }
    ValueTask ExecuteAsync(AgentCommand command, CancellationToken cancellationToken);
}
