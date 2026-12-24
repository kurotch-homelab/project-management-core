using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Sync;

public enum InputKind { LocalOnly, WorkActivity }
public sealed record InputRecord(InputKind Kind, DateTimeOffset CapturedAt);

/// <summary>
/// Read consecutive records from an append-only file generation, starting at the given
/// zero-based record offset. Read only from a handle matching the requested identity.
/// Return no records if the file was replaced before opening the handle.
/// </summary>
public interface IInputReader : IFileIdentityProvider
{
    ValueTask<IReadOnlyList<InputRecord>> ReadAsync(string path, string identity, long offset,
        CancellationToken cancellationToken);
}
