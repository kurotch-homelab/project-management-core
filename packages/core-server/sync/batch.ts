export interface DeviceEvent {
  eventId: string;
  position: number;
  /** The captured second of version 1, or the start of a version 2 interval. */
  start: string;
  /** Both are null for version 1. */
  end: string | null;
  workspace: string | null;
}

interface Batch {
  protocolVersion: 1 | 2;
  deviceId: string;
  events: DeviceEvent[];
}

export const maxBatchBytes = 512 * 1024;
/** For every version. Version 1 has no limit of its own, so this only protects the memory of the server. */
export const maxBodyBytes = 4 * 1024 * 1024;
const daySeconds = 24 * 60 * 60;

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

/** Text shown to the owner: whole characters, no control characters, a limited number of code points. */
export function plainText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length <= maximum * 2 && !/[\p{Cc}\p{Cs}]/u.test(value) &&
    value.trim() !== "" && [...value].length <= maximum;
}

export function workspaceName(value: unknown): value is string {
  return plainText(value, 200) && value.trim() === value;
}

function instant(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value.replace("Z", ".000Z");
}

function event(value: unknown, version: 1 | 2): DeviceEvent | null {
  if (!record(value) || Object.keys(value).length !== (version === 1 ? 3 : 5) || !identifier(value.eventId) ||
      typeof value.position !== "number" || value.position < 1) return null;
  const { eventId, position } = value;
  if (version === 1) return instant(value.capturedAt) ? { eventId, position, start: value.capturedAt, end: null, workspace: null } : null;
  const { start, end, workspace } = value;
  if (!instant(start) || !instant(end) || !workspaceName(workspace)) return null;
  const seconds = (Date.parse(end) - Date.parse(start)) / 1000;
  return seconds > 0 && seconds <= daySeconds ? { eventId, position, start, end, workspace } : null;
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

/** Numbers which are not exact safe integers become null. */
export function parseWire(text: string): unknown {
  try {
    return JSON.parse(text, exactInteger);
  } catch {
    return undefined;
  }
}

/** The version to answer with. A request which does not tell one is answered as version 1. */
export function replyVersion(value: unknown): 1 | 2 {
  return record(value) && value.protocolVersion === 2 ? 2 : 1;
}

export function parseBatch(value: unknown, bytes: number): Batch | "invalidRequest" | "unsupportedVersion" {
  if (!record(value) || typeof value.protocolVersion !== "number" || value.protocolVersion < 0) return "invalidRequest";
  const { protocolVersion: version, deviceId, events } = value;
  if (version !== 1 && version !== 2) return "unsupportedVersion";
  if (Object.keys(value).length !== 3 || !identifier(deviceId) || !Array.isArray(events) || !events.length ||
      (version === 2 && (events.length > 500 || bytes > maxBatchBytes))) return "invalidRequest";
  const parsed = events.map(row => event(row, version));
  return parsed.every(row => row !== null) ? { protocolVersion: version, deviceId, events: parsed } : "invalidRequest";
}
