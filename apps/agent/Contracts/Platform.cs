namespace ProjectManagement.Agent.Contracts;

/// <summary>端末の資格情報は OS の安全な保管先で管理する。未登録は null。</summary>
public interface IDeviceCredentialStore
{
    ValueTask<string?> ReadAsync(string deviceId, CancellationToken cancellationToken);
    ValueTask SaveAsync(string deviceId, string credential, CancellationToken cancellationToken);
    ValueTask DeleteAsync(string deviceId, CancellationToken cancellationToken);
}

/// <summary>同じパスでもファイルが差し替われば異なる識別子を返す。見つからない場合は null。</summary>
public interface IFileIdentityProvider
{
    ValueTask<string?> IdentifyAsync(string path, CancellationToken cancellationToken);
}

public interface ILoginStartup
{
    ValueTask<bool> IsEnabledAsync(CancellationToken cancellationToken);
    ValueTask SetEnabledAsync(bool enabled, CancellationToken cancellationToken);
}

/// <summary>設定された本体の Web 画面を既定ブラウザーで開く。</summary>
public interface IWebLauncher
{
    ValueTask OpenAsync(CancellationToken cancellationToken);
}
