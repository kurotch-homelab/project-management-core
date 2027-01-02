using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;

namespace DesktopChecks;

internal static partial class Program
{
    static async Task PublishedCheck(string executable)
    {
        var directory = Directory.CreateTempSubdirectory("agent-fixture-");
        var logs = Directory.CreateDirectory(Path.Combine(directory.FullName, "logs"));
        File.WriteAllText(Path.Combine(logs.FullName, "sample.jsonl"), JsonSerializer.Serialize(new
        {
            timestamp = "2026-01-01T00:00:00Z",
            uuid = "example-entry",
            cwd = directory.FullName,
            type = "user"
        }) + "\n");
        using var listener = new TcpListener(IPAddress.Loopback, 0); listener.Start();
        int port = ((IPEndPoint)listener.LocalEndpoint).Port;
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(45));
        async Task Start(string phase)
        {
            var args = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true };
            foreach (var arg in new[] { "--fixture-v2", directory.FullName, port.ToString(), phase }) args.ArgumentList.Add(arg);
            using var process = Process.Start(args)!;
            try { await process.WaitForExitAsync(limit.Token); Check(process.ExitCode == 0, "Published fixture phase " + phase); }
            finally { if (!process.HasExited) process.Kill(true); }
        }
        async Task Hub()
        {
            string? digest = null, last = null;
            for (int i = 0; i < 4; i++)
            {
                using var socket = await listener.AcceptTcpClientAsync(limit.Token); using var stream = socket.GetStream();
                using var reader = new StreamReader(stream, System.Text.Encoding.UTF8, leaveOpen: true);
                var request = await reader.ReadLineAsync(limit.Token); int length = 0; string? bearer = null; bool chunked = false;
                while (await reader.ReadLineAsync(limit.Token) is { Length: > 0 } header)
                {
                    if (header.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase)) length = int.Parse(header.Split(':')[1]);
                    if (header.StartsWith("Authorization: Bearer ", StringComparison.OrdinalIgnoreCase)) bearer = header[22..];
                    if (header.Contains("chunked", StringComparison.OrdinalIgnoreCase)) chunked = true;
                }
                var body = new System.Text.StringBuilder();
                do
                {
                    if (chunked) { length = Convert.ToInt32(await reader.ReadLineAsync(limit.Token), 16); if (length == 0) break; }
                    var payload = new char[length]; if (await reader.ReadBlockAsync(payload, limit.Token) != length) throw new EndOfStreamException(); body.Append(payload);
                    if (chunked) await reader.ReadLineAsync(limit.Token);
                } while (chunked);
                using var json = JsonDocument.Parse(body.ToString()); var root = json.RootElement;
                string result; int status;
                if (i == 0)
                {
                    Check(request!.Contains("/v1/device-registrations") && bearer == null, "Register");
                    digest = root.GetProperty("credentialSha256").GetString();
                    result = JsonSerializer.Serialize(new { protocolVersion = 2, deviceId = "device", number = 1, receivedThrough = 0, expiresAt = "2032-01-01T00:00:00Z" }); status = 201;
                }
                else
                {
                    Check(ProjectManagement.Agent.Sync.DeviceProfile.Hash(bearer!) == digest, "Authentication");
                    if (i == 1) { Check(request!.Contains("/v1/device-status"), "Startup status"); result = JsonSerializer.Serialize(new { protocolVersion = 2, receivedThrough = 0 }); status = 200; }
                    else
                    {
                        Check(request!.Contains("/v1/device-events"), "Events");
                        if (i == 2) { last = body.ToString(); continue; }
                        Check(last == body.ToString(), "Retry identical after process restart");
                        result = JsonSerializer.Serialize(new { protocolVersion = 2, deviceId = "device", receivedThrough = 1 }); status = 200;
                    }
                }
                var bytes = System.Text.Encoding.UTF8.GetBytes($"HTTP/1.1 {status} OK\r\nConnection: close\r\nContent-Length: {result.Length}\r\nContent-Type: application/json\r\n\r\n" + result);
                await stream.WriteAsync(bytes, limit.Token);
            }
        }
        try
        {
            var hub = Hub(); await Start("first"); await Start("retry"); await hub;
            Console.WriteLine("Published registration, status, lost receipt and restart replay passed.");
        }
        finally { await Start("clean"); directory.Delete(true); }
    }
}
