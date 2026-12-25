import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { ClientSecretPost, type ClientAuth } from "openid-client";

const maxBytes = 16 * 1024;
const maxLifetime = 3600;
const assertionType = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const timestamp = (value: unknown): value is number => Number.isSafeInteger(value);

function validAssertion(token: string) {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every(part =>
    part.length > 0 && Buffer.from(part, "base64url").toString("base64url") === part)) return false;
  const { alg, b64 } = decodeProtectedHeader(token);
  const { exp, iat, nbf, iss, sub, aud } = decodeJwt(token);
  const audiences = Array.isArray(aud) ? aud : [aud];
  const now = Math.floor(Date.now() / 1000);
  // These are file format and freshness checks. The authorization server verifies
  // the workload signature and its issuer, subject and audience binding.
  return nonempty(alg) && alg.toLowerCase() !== "none" && b64 !== false &&
    nonempty(iss) && nonempty(sub) && audiences.length > 0 && audiences.every(nonempty) &&
    timestamp(exp) && exp > now && exp - now <= maxLifetime &&
    (iat === undefined || (timestamp(iat) && iat <= now && exp - iat <= maxLifetime)) &&
    (nbf === undefined || (timestamp(nbf) && nbf <= now));
}

async function readAssertion(path: string) {
  try {
    // Follow the operator's mounted path on every exchange, including atomic
    // symlink rotations. Open nonblocking so a FIFO cannot stall login.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes) throw new Error();
      const bytes = Buffer.alloc(maxBytes + 1);
      let size = 0;
      while (size < bytes.length) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      if (size > maxBytes) throw new Error();
      const token = bytes.toString("latin1", 0, size).replace(/\r?\n$/, "");
      if (!validAssertion(token)) throw new Error();
      return token;
    } finally {
      await file.close();
    }
  } catch {
    // File system paths and decoder errors can contain sensitive input.
    throw new Error("Client assertion unavailable");
  }
}

export function clientAuthentication(env: NodeJS.ProcessEnv): ClientAuth | null {
  const { OIDC_CLIENT_SECRET: secret, OIDC_CLIENT_ASSERTION_FILE: path, OIDC_ISSUER: issuer } = env;
  if (path === undefined) return nonempty(secret) ? ClientSecretPost(secret) : null;
  if (secret !== undefined || !isAbsolute(path) || path.includes("\0")) return null;
  return async (server, client, body) => {
    if (server.issuer !== issuer || body.get("grant_type") !== "authorization_code") {
      throw new Error("Unexpected assertion destination");
    }
    const assertion = await readAssertion(path);
    body.set("client_id", client.client_id);
    body.set("client_assertion_type", assertionType);
    body.set("client_assertion", assertion);
  };
}
