namespace ProjectManagement.Agent.Contracts;

// Current-user resources owned by the agent. The installer may share Root;
// only the children named here belong to application data.
public static class AgentStorage
{
    public const string Service = "ProjectManagement.Agent";
    public const string LoginId = "org.projectmanagement.agent";
    public const string DemoLoginId = LoginId + ".demo";
    public const string Lease = "resident.lock";
    public const string LoginModeFile = "login-demo";
    public static string Root => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), Service);
    public static string Profile(string root, bool demo) => Path.Combine(root, demo ? "demo" : "device");
    public static DirectoryInfo CreateScratch()
    {
        var scratch = Directory.CreateDirectory(Path.Combine(Root, "scratch"));
        return scratch.CreateSubdirectory(Guid.NewGuid().ToString("N"));
    }
    public static FileStream Lock(string root)
    {
        if ((Directory.CreateDirectory(root).Attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Unexpected data directory link.");
        return new FileStream(Path.Combine(root, Lease), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, 1, FileOptions.DeleteOnClose);
    }

    // Called only with the resident lease held, after all profile handles close.
    public static void RemoveProfiles(string root)
    {
        if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Unexpected data directory link.");
        foreach (var demo in new[] { false, true })
        {
            var path = Profile(root, demo);
            if (Directory.Exists(path)) Directory.Delete(path, recursive: true);
        }
        var scratch = Path.Combine(root, "scratch");
        if (Directory.Exists(scratch)) Directory.Delete(scratch, recursive: true);
        File.Delete(Path.Combine(root, LoginModeFile));
    }
}
