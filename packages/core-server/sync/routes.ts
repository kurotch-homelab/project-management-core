import type { Handler } from "hono";
import type { Pool } from "pg";
import { authorizedDevice, jsonContent, lockAuthorizedDevice, readText, refuseDevice } from "./auth.ts";
import { identifier, maxBatchBytes, maxBodyBytes, parseBatch, parseWire, plainText, record, replyVersion } from "./batch.ts";
import { registerDevice } from "./pairing.ts";
import { saveEvents } from "./postgres.ts";
import { lockDeviceTurn } from "./scope.ts";
import { transaction } from "./transaction.ts";

export function receiveDeviceEvents(pool: Pool | null): Handler {
  return async c => {
    try {
      const device = await authorizedDevice(c, pool);
      // An unknown sender only gets its version back, so less of its body is read.
      const text = await readText(c, device ? maxBodyBytes : maxBatchBytes);
      const value = text === null ? undefined : parseWire(text);
      const protocolVersion = replyVersion(value);
      const expired = () => refuseDevice(c, pool, protocolVersion);
      if (!pool || !device) return await expired();
      if (text === null) return c.body(null, 413);
      if (!jsonContent(c)) return c.json({ protocolVersion, code: "invalidRequest" }, 400);
      const batch = parseBatch(value, Buffer.byteLength(text));
      if (batch === "invalidRequest") return c.json({ protocolVersion, code: batch }, 400);
      if (batch === "unsupportedVersion") return c.json({ protocolVersion: 2, code: batch }, 422);
      if (batch.deviceId !== device.deviceId) return await expired();
      const through = await saveEvents(pool, device, batch.events);
      if (through === "credentialExpired") return await expired();
      if (through === "eventConflict") return c.json({ protocolVersion, code: through }, 409);
      return c.json({ protocolVersion, deviceId: device.deviceId, receivedThrough: through });
    } catch {
      return c.body(null, 503);
    }
  };
}

const maxSmallBody = 2048;
const protocolVersion = 2;

export function receiveDeviceStatus(pool: Pool | null): Handler {
  return async c => {
    const expired = () => refuseDevice(c, pool, protocolVersion);
    try {
      const device = await authorizedDevice(c, pool);
      if (!pool || !device) return await expired();
      const text = jsonContent(c) ? await readText(c, maxSmallBody) : null;
      const value = text === null ? undefined : parseWire(text);
      if (!record(value) || Object.keys(value).length !== 4 || value.protocolVersion !== protocolVersion || !identifier(value.deviceId) ||
          !plainText(value.appVersion, 40) || typeof value.pending !== "number" || value.pending < 0) {
        return c.json({ protocolVersion, code: "invalidRequest" }, 400);
      }
      if (value.deviceId !== device.deviceId) return await expired();
      const receivedThrough = await transaction(pool, async db => {
        // The device may number its unsent events anew from this position, so a batch being saved comes first.
        await lockDeviceTurn(db, device.deviceId);
        const through = await lockAuthorizedDevice(db, device);
        if (through === undefined) return undefined;
        await db.query("UPDATE public.sync_devices SET app_version = $2, pending = $3, last_seen_at = clock_timestamp() WHERE device_id = $1",
          [device.deviceId, value.appVersion, value.pending]);
        return Number(through);
      });
      return receivedThrough === undefined ? await expired() : c.json({ protocolVersion, receivedThrough });
    } catch {
      return c.body(null, 503);
    }
  };
}

/**
 * A budget for the whole process. The endpoint needs no login, and addresses in forwarded headers can be forged,
 * so callers are not told apart. Returns the seconds to wait, or 0 when the request may proceed.
 */
export function registrationBudget(now = () => performance.now() / 1000, burst = 30, perSecond = 0.5) {
  let tokens = burst, at = now();
  return () => {
    const time = now();
    tokens = Math.min(burst, tokens + (time - at) * perSecond);
    at = time;
    if (tokens < 1) return Math.max(1, Math.ceil((1 - tokens) / perSecond));
    tokens--;
    return 0;
  };
}

export function receiveDeviceRegistration(pool: Pool | null, wait = registrationBudget()): Handler {
  return async c => {
    const retryAfter = wait();
    if (retryAfter) {
      c.header("Retry-After", String(retryAfter));
      return c.json({ protocolVersion, code: "tooManyRequests" }, 429);
    }
    try {
      const text = jsonContent(c) ? await readText(c, maxSmallBody) : null;
      const value = text === null ? undefined : parseWire(text);
      if (!record(value) || Object.keys(value).length !== 5 || value.protocolVersion !== protocolVersion ||
          typeof value.code !== "string" || value.code.length < 1 || value.code.length > 64 ||
          typeof value.credentialSha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.credentialSha256) ||
          !plainText(value.name, 60) || (value.platform !== "windows" && value.platform !== "macos")) {
        return c.json({ protocolVersion, code: "invalidRequest" }, 400);
      }
      if (!pool) return c.body(null, 503);
      const result = await registerDevice(pool, { code: value.code, credentialDigest: Buffer.from(value.credentialSha256, "hex"),
        name: value.name.trim(), platform: value.platform });
      if (!result) return c.json({ protocolVersion, code: "codeInvalid" }, 410);
      const { created, ...registered } = result;
      return c.json({ protocolVersion, ...registered }, created ? 201 : 200);
    } catch {
      // The error may carry the digests of the request. Nothing about it is logged.
      return c.body(null, 503);
    }
  };
}
