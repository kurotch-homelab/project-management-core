import { createHash } from "node:crypto";
import type { Handler } from "hono";
import type { Pool } from "pg";
import { parseBatch } from "./batch.ts";
import { authorizedDevice, saveEvents } from "./postgres.ts";

export function receiveDeviceEvents(pool: Pool | null): Handler {
  return async c => {
    const protocolVersion = 1;
    const expired = () => c.json({ protocolVersion, code: "credentialExpired" }, 401);
    const token = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(c.req.header("Authorization") ?? "")?.[1];
    if (!pool || !token) return expired();
    const digest = createHash("sha256").update(token).digest();
    try {
      const device = await authorizedDevice(pool, digest);
      if (!device) return expired();
      if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        return c.json({ protocolVersion, code: "invalidRequest" }, 400);
      }
      const batch = parseBatch(await c.req.text());
      if (batch === "invalidRequest") return c.json({ protocolVersion, code: batch }, 400);
      if (batch === "unsupportedVersion") return c.json({ protocolVersion, code: batch }, 422);
      if (batch.deviceId !== device) return expired();
      const through = await saveEvents(pool, digest, device, batch.events);
      if (through === "credentialExpired") return expired();
      if (through === "eventConflict") return c.json({ protocolVersion, code: through }, 409);
      return c.json({ protocolVersion, deviceId: device, receivedThrough: through });
    } catch {
      return c.body(null, 503);
    }
  };
}
