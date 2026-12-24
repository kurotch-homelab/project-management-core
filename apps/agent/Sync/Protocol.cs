using System.Globalization;
using System.Net;
using System.Text.Json;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Sync;

internal sealed record DeviceEvent(string EventId, long Position, string CapturedAt);
internal sealed record EventBatch(int ProtocolVersion, string DeviceId, DeviceEvent[] Events);
internal sealed record Reply(SyncPhase Phase, long? ReceivedThrough = null);

internal static class Protocol
{
    internal const long MaxPosition = 9007199254740991;
    internal const string Timestamp = "yyyy-MM-dd'T'HH:mm:ss'Z'";
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        PropertyNameCaseInsensitive = false,
        NumberHandling = System.Text.Json.Serialization.JsonNumberHandling.Strict,
        AllowDuplicateProperties = false
    };

    internal static bool IsIdentifier(string? value) =>
        value is { Length: >= 1 and <= 64 } && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-');

    internal static bool IsTimestamp(string? value) =>
        DateTime.TryParseExact(value, Timestamp, CultureInfo.InvariantCulture, DateTimeStyles.None, out _);

    internal static Reply ReadReply(HttpStatusCode status, string body, string deviceId, long sentThrough)
    {
        var retry = new Reply(SyncPhase.WaitingToRetry);
        try
        {
            using var document = JsonDocument.Parse(body, new JsonDocumentOptions { AllowDuplicateProperties = false });
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !TryInteger(root, "protocolVersion", 1, out var version)
                || version != 1) return retry;
            if (status == HttpStatusCode.OK && root.GetPropertyCount() == 3 &&
                root.TryGetProperty("deviceId", out var device) && device.ValueKind == JsonValueKind.String &&
                device.ValueEquals(deviceId) && TryInteger(root, "receivedThrough", sentThrough, out var through))
                return new(SyncPhase.Running, through);

            if (root.GetPropertyCount() != 2 || !root.TryGetProperty("code", out var code)
                || code.ValueKind != JsonValueKind.String) return retry;
            return (status, code.GetString()) switch
            {
                (HttpStatusCode.Unauthorized, "credentialExpired") => new(SyncPhase.CredentialExpired),
                (HttpStatusCode.UnprocessableEntity, "unsupportedVersion") => new(SyncPhase.UpdateRequired),
                (HttpStatusCode.BadRequest, "invalidRequest") or (HttpStatusCode.Conflict, "eventConflict") =>
                    new(SyncPhase.Stopped),
                _ => retry
            };
        }
        catch (JsonException) { return retry; }
    }

    private static bool TryInteger(JsonElement root, string name, long maximum, out long value)
    {
        value = 0;
        if (!root.TryGetProperty(name, out var number) || number.ValueKind != JsonValueKind.Number ||
            !number.TryGetDecimal(out var candidate) || candidate < 0 || candidate > maximum) return false;
        value = (long)candidate;
        // The original token must be exactly integral, even when converting to decimal rounded it.
        return JsonElement.DeepEquals(number, JsonSerializer.SerializeToElement(value));
    }
}
