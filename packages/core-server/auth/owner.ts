import { randomBytes, randomUUID } from "node:crypto";
import type { Context, Env, Hono, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import * as oidc from "openid-client";
import { clientAuthentication } from "./client-auth.ts";

function httpsUrl(value?: string) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash ? url : null;
}

function configuration(env: NodeJS.ProcessEnv) {
  const origin = httpsUrl(env.APP_ORIGIN);
  const issuer = httpsUrl(env.OIDC_ISSUER);
  const { OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: clientSecret, OIDC_OWNER_SUBJECT: subject } = env;
  const clientAuth = clientAuthentication(env);
  if (!origin || origin.pathname !== "/" || !issuer || !clientId || !clientAuth || !subject) return null;
  return { origin: origin.origin, issuer, issuerId: env.OIDC_ISSUER!, clientId, clientSecret, clientAuth, subject };
}

// Only opaque random handles leave this process. Outstanding logins and sessions
// have independent lifetimes and capacities. Restarting the server revokes both.
function expiringHandles<T>(capacity: number) {
  const entries = new Map<string, { value: T; until: number }>();
  return {
    put(value: T, until: number) {
      for (const [key, entry] of entries) if (entry.until <= Date.now()) entries.delete(key);
      if (entries.size >= capacity) entries.delete(entries.keys().next().value!);
      const key = randomBytes(32).toString("base64url");
      entries.set(key, { value, until });
      return key;
    },
    get(key?: string) {
      const entry = key === undefined ? undefined : entries.get(key);
      return entry && entry.until > Date.now() ? entry.value : undefined;
    },
    remove(key?: string) {
      if (key) entries.delete(key);
    },
  };
}

const sessionCookie = "__Host-owner";
const flowCookie = "__Host-login";
const cookies = { path: "/", secure: true, httpOnly: true, sameSite: "Lax" } as const;
const settings = "/?view=settings";
const flowSeconds = 300;

export function ownerAccess(env: NodeJS.ProcessEnv) {
  const config = configuration(env);
  const flows = expiringHandles<{ state: string; nonce: string; verifier: string; redeeming: boolean }>(1024);
  const sessions = expiringHandles<string>(128);
  let discovery: Promise<oidc.Configuration> | undefined;

  function provider() {
    if (!config) throw new Error("Login unavailable");
    discovery ??= oidc.discovery(config.issuer, config.clientId, config.clientSecret, config.clientAuth, {
      execute: [oidc.enableNonRepudiationChecks],
    }).catch(() => {
      discovery = undefined;
      throw new Error("Login unavailable");
    });
    return discovery;
  }

  function sameOrigin(c: Context) {
    return config !== null && c.req.header("Origin") === config.origin;
  }

  function revoke(c: Context) {
    sessions.remove(getCookie(c, sessionCookie));
    deleteCookie(c, sessionCookie, cookies);
  }

  const sessionTag = (c: Context) => sessions.get(getCookie(c, sessionCookie));

  const guard: MiddlewareHandler = async (c, next) => {
    if (!sessionTag(c)) return c.body(null, 401);
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method) && !sameOrigin(c)) return c.body(null, 403);
    await next();
  };

  function register<E extends Env>(app: Hono<E>) {
    app.post("/auth/login", async c => {
      if (!config) return c.redirect(settings + "&login=unavailable", 303);
      if (!sameOrigin(c)) return c.body(null, 403);
      revoke(c);
      flows.remove(getCookie(c, flowCookie));
      try {
        const client = await provider();
        const flow = { state: oidc.randomState(), nonce: oidc.randomNonce(), verifier: oidc.randomPKCECodeVerifier(), redeeming: false };
        const url = oidc.buildAuthorizationUrl(client, {
          redirect_uri: config.origin + "/auth/callback", scope: "openid", response_type: "code",
          state: flow.state, nonce: flow.nonce, code_challenge_method: "S256",
          code_challenge: await oidc.calculatePKCECodeChallenge(flow.verifier),
        });
        const handle = flows.put(flow, Date.now() + flowSeconds * 1000);
        setCookie(c, flowCookie, handle, { ...cookies, maxAge: flowSeconds });
        return c.redirect(url.href, 303);
      } catch {
        return c.redirect(settings + "&login=unavailable", 303);
      }
    });
    app.get("/auth/callback", async c => {
      const handle = getCookie(c, flowCookie);
      const flow = flows.get(handle);
      deleteCookie(c, flowCookie, cookies);
      if (config && flow && !flow.redeeming) {
        flow.redeeming = true;
        try {
          const callback = new URL("/auth/callback", config.origin);
          callback.search = new URL(c.req.url).search;
          const response = await oidc.authorizationCodeGrant(await provider(), callback, {
            expectedState: flow.state, expectedNonce: flow.nonce, pkceCodeVerifier: flow.verifier, idTokenExpected: true,
          });
          const identity = response.claims();
          if (flows.get(handle) === flow && identity?.iss === config.issuerId && identity.sub === config.subject) {
            const until = Math.min(identity.exp * 1000, Date.now() + 8 * 3600_000);
            const maxAge = Math.floor((until - Date.now()) / 1000);
            if (maxAge > 0) {
              const key = sessions.put(randomUUID(), until);
              setCookie(c, sessionCookie, key, { ...cookies, maxAge });
              return c.redirect(settings, 303);
            }
          }
        } catch {
          // Provider errors may contain credentials or callback parameters.
        } finally {
          flows.remove(handle);
        }
      }
      return c.redirect(settings + "&login=denied", 303);
    });
    app.post("/auth/logout", c => {
      if (!sameOrigin(c)) return c.body(null, 403);
      revoke(c);
      flows.remove(getCookie(c, flowCookie));
      deleteCookie(c, flowCookie, cookies);
      return c.body(null, 204);
    });
  }
  return { guard, register, sessionTag, origin: config?.origin };
}
