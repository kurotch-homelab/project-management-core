export interface DeviceEvent {
  eventId: string;
  position: number;
  capturedAt: string;
}

interface Batch {
  deviceId: string;
  events: DeviceEvent[];
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function event(value: unknown): value is DeviceEvent {
  if (!record(value) || Object.keys(value).length !== 3 || !identifier(value.eventId) ||
      typeof value.position !== "number" || !Number.isSafeInteger(value.position) || value.position < 1 ||
      typeof value.capturedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value.capturedAt)) return false;
  const date = new Date(value.capturedAt);
  return Number.isFinite(date.getTime()) && date.toISOString() === value.capturedAt.replace("Z", ".000Z");
}

// Node's JSON reviver exposes the original token, before conversion to a double.
function exactInteger(_key: string, value: unknown, context?: { source?: string }) {
  if (typeof value !== "number") return value;
  if (!Number.isSafeInteger(value) || !context?.source) return null;
  const [coefficient, exponent = "0"] = context.source.split(/[eE]/);
  const [whole, fraction = ""] = coefficient.split(".");
  const places = fraction.length - Number(exponent);
  return places > 0 && /[1-9]/.test((whole + fraction).slice(-places)) ? null : value;
}

export function parseBatch(text: string): Batch | "invalidRequest" | "unsupportedVersion" {
  let value: unknown;
  try {
    value = JSON.parse(text, exactInteger);
  } catch {
    return "invalidRequest";
  }
  if (!record(value) || typeof value.protocolVersion !== "number" || value.protocolVersion < 0) return "invalidRequest";
  if (value.protocolVersion !== 1) return "unsupportedVersion";
  if (Object.keys(value).length !== 3 || !identifier(value.deviceId) ||
      !Array.isArray(value.events) || !value.events.length || !value.events.every(event)) return "invalidRequest";
  return { deviceId: value.deviceId, events: value.events };
}
