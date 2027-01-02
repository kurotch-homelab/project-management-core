using System.Text.Json;

namespace ProjectManagement.Agent.Contracts;

public static class DeviceLabels
{
    static readonly Dictionary<string, string> Words = Load();

    static Dictionary<string, string> Load()
    {
        using var stream = typeof(DeviceLabels).Assembly.GetManifestResourceStream("DeviceLabels")!;
        return JsonSerializer.Deserialize<Dictionary<string, string>>(stream)!;
    }

    public static string Label(string key) => Words[key];
}
