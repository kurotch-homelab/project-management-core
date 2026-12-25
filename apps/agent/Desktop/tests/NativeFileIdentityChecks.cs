using System.Runtime.InteropServices;
using ProjectManagement.Agent.Platform;

namespace DesktopChecks;

internal static partial class Program
{
    private static void CheckNativeFileIdentity(string expectedRid)
    {
        Check(expectedRid is "osx-arm64" or "win-x64" && RuntimeInformation.RuntimeIdentifier == expectedRid,
            "Native identity checks require the requested macOS arm64 or Windows x64 runtime.");

        var directory = Directory.CreateTempSubdirectory("agent-identity-");
        try
        {
            var selected = Path.Combine(directory.FullName, "sample.activity");
            var replacement = Path.Combine(directory.FullName, "replacement.activity");
            File.WriteAllText(selected, "2025-12-01T01:00:00Z\n");
            string original;
            using (var handle = File.OpenHandle(selected, share: FileShare.ReadWrite))
            {
                original = FileIdentity.FromHandle(handle);
                Check(!string.IsNullOrWhiteSpace(original), "An open input must have an identity.");
                File.AppendAllText(selected, "2025-12-01T02:00:00Z\n");
                Check(FileIdentity.FromHandle(handle) == original, "Appending changed the open file's identity.");
            }
            using (var reopened = File.OpenHandle(selected))
                Check(FileIdentity.FromHandle(reopened) == original, "Reopening changed the file identity.");

            // Keep both files on the same volume and give them identical content.
            File.Copy(selected, replacement);
            File.Move(replacement, selected, overwrite: true);
            using var changed = File.OpenHandle(selected);
            var next = FileIdentity.FromHandle(changed);
            Check(!string.IsNullOrWhiteSpace(next) && next != original, "Replacement at the same path must have a new identity.");
        }
        finally { directory.Delete(recursive: true); }
        Console.WriteLine($"Native file identity passed ({expectedRid}): append, reopen and same-path replacement.");
    }
}
