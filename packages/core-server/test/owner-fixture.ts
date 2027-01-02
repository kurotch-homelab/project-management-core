import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT, type JWTPayload } from "jose";

export const organization = "00000000-0000-4000-8000-000000000001";
export const otherOrganization = "00000000-0000-4000-8000-000000000007";
export const projectId = "00000000-0000-4000-8000-000000000006";
export const clientId = "00000000-0000-4000-8000-000000000004";
const user = "00000000-0000-4000-8000-000000000002";
const member = "00000000-0000-4000-8000-000000000003";

// All origins, TLS trust and identities belong to this test process.
export async function ownerFixture(t: TestContext, organizations = [organization]) {
  const dir = await mkdtemp(join(tmpdir(), "owner-session-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const certFile = join(dir, "cert.pem");
  const keyFile = join(dir, "key.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
    "-keyout", keyFile, "-out", certFile], { stdio: "ignore" });
  const cert = await readFile(certFile, "utf8");
  const oldTrust = getCACertificates();
  setDefaultCACertificates([cert]);
  t.after(() => setDefaultCACertificates(oldTrust));
  const tls = { cert, key: await readFile(keyFile) };
  async function listen(server: Server) {
    const connections = new Set<Duplex>();
    // Closing an idle connection after a while can meet a request that is just being sent on it, on a slow machine most of all.
    server.keepAliveTimeout = 0;
    server.on("connection", socket => {
      connections.add(socket);
      socket.once("close", () => connections.delete(socket));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      for (const socket of connections) socket.destroy();
      return closed;
    });
    return "https://127.0.0.1:" + (server.address() as AddressInfo).port;
  }
  const web = createServer(tls);
  const origin = await listen(web);
  const provider = createServer(tls);
  const issuer = await listen(provider);
  const keys = await generateKeyPair("RS256");
  const untrustedKeys = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(keys.publicKey), kid: "fixture-key", alg: "RS256" };
  const codes = new Map<string, { request: URLSearchParams; subject?: string }>();
  const env = {
    APP_ORIGIN: origin, OIDC_ISSUER: issuer, OIDC_CLIENT_ID: "example-app",
    OIDC_CLIENT_SECRET: "fixture-client-secret", OIDC_OWNER_SUBJECT: "example-owner",
    SOLIDTIME_TOKEN: "fixture-read-token", SOLIDTIME_USER_ID: user,
    SOLIDTIME_API_BASE_URL: issuer + "/api/", SOLIDTIME_ORGANIZATION_IDS: organizations.join(","),
    SOLIDTIME_SELECTION_FILE: join(dir, "selection.json"),
  };
  let verifyWorkload: ((token: string) => Promise<void>) | undefined;
  async function workloadCredentials() {
    const workload = await generateKeyPair("RS256");
    const binding = { issuer: "https://workload.example.test", subject: "example-workload", audience: "urn:example:exchange" };
    const received: string[] = [];
    verifyWorkload = async token => {
      const { payload } = await jwtVerify(token, workload.publicKey, { ...binding, algorithms: ["RS256"] });
      received.push(payload.jti!);
    };
    function issue(jti: string, overrides?: JWTPayload) {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({ iss: binding.issuer, sub: binding.subject, aud: binding.audience,
        iat: now, exp: now + 300, jti, ...overrides }).setProtectedHeader({ alg: "RS256" }).sign(workload.privateKey);
    }
    const path = join(dir, "assertion.jwt");
    const { OIDC_CLIENT_SECRET, ...configuration } = env;
    return { path, env: { ...configuration, OIDC_CLIENT_ASSERTION_FILE: path }, issue, received };
  }
  const entries = [{
    id: "00000000-0000-4000-8000-000000000005", project_id: projectId as string | null,
    type: "work", billable: true, start: "2025-12-24T11:00:00Z", end: "2025-12-24T11:01:00Z",
  }];
  const clients = [{ id: clientId, name: "Example client", is_archived: false }];
  const upstream = { entries, clients, extraProjects: [] as { id: string; name: string; is_archived: boolean; is_billable: boolean; client_id: string | null }[], tokenIssuer: issuer, subject: env.OIDC_OWNER_SUBJECT as string | undefined, ttl: 3600, user, member,
    organizationEntries: false, reads: [] as string[], tokenRequests: 0, redirectToken: false, tokenAudience: env.OIDC_CLIENT_ID,
    denyAssignment: false, wrongKey: false, wrongNonce: false, fail: false,
    entriesRead: undefined as ((when: "before" | "after", from: string) => Promise<void> | void) | undefined };
  let nextMembershipRead: (() => Promise<void>) | undefined;
  function holdMembership() {
    let markReached!: () => void;
    let release!: () => void;
    const reached = new Promise<void>(resolve => { markReached = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    nextMembershipRead = () => {
      markReached();
      return resume;
    };
    return { reached, release };
  }
  const json = (res: ServerResponse, data: unknown) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(data));
  };
  async function respond(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, issuer);
    if (url.pathname.startsWith("/secondary/api/")) url.pathname = url.pathname.slice("/secondary".length);
    if (url.pathname === "/.well-known/openid-configuration") return json(res, {
      issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
      jwks_uri: issuer + "/keys", response_types_supported: ["code"], subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"],
    });
    if (url.pathname === "/keys") return json(res, { keys: [jwk] });
    if (url.pathname === "/authorize") {
      assert.equal(url.searchParams.get("redirect_uri"), origin + "/auth/callback");
      assert.equal(url.searchParams.get("client_id"), env.OIDC_CLIENT_ID);
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      const callback = new URL("/auth/callback", origin);
      callback.searchParams.set("state", url.searchParams.get("state")!);
      if (upstream.denyAssignment) {
        callback.searchParams.set("error", "access_denied");
      } else {
        const code = randomBytes(24).toString("hex");
        codes.set(code, { request: url.searchParams, subject: upstream.subject });
        callback.searchParams.set("code", code);
      }
      return res.writeHead(302, { Location: callback.href }).end();
    }
    if (url.pathname === "/token") {
      upstream.tokenRequests++;
      assert.equal(req.method, "POST");
      if (upstream.redirectToken) return res.writeHead(307, { Location: origin + "/unexpected-exchange" }).end();
      let body = "";
      for await (const chunk of req) body += chunk;
      const params = new URLSearchParams(body);
      const code = params.get("code")!;
      const grant = codes.get(code);
      codes.delete(code);
      assert.ok(grant);
      const { request, subject } = grant;
      assert.equal(params.get("grant_type"), "authorization_code");
      assert.equal(params.get("client_id"), env.OIDC_CLIENT_ID);
      if (verifyWorkload) {
        assert.ok(!params.has("client_secret") && !req.headers.authorization);
        assert.equal(params.get("client_assertion_type"), "urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
        const assertion = params.get("client_assertion")!;
        try {
          await verifyWorkload(assertion);
        } catch {
          // Even an upstream error echoing a synthetic credential must stay private.
          res.statusCode = 400;
          return json(res, { error: "invalid_client", error_description: assertion });
        }
      } else {
        assert.ok(params.get("client_secret") === env.OIDC_CLIENT_SECRET);
        assert.ok(!params.has("client_assertion") && !params.has("client_assertion_type"));
      }
      assert.equal(params.get("redirect_uri"), request.get("redirect_uri"));
      assert.equal(createHash("sha256").update(params.get("code_verifier")!).digest("base64url"), request.get("code_challenge"));
      const token = await new SignJWT({ sub: subject, nonce: upstream.wrongNonce ? "different" : request.get("nonce") })
        .setProtectedHeader({ alg: "RS256", kid: jwk.kid }).setIssuer(upstream.tokenIssuer)
        .setAudience(upstream.tokenAudience).setIssuedAt()
        .setExpirationTime(Math.floor(Date.now() / 1000) + upstream.ttl).sign(upstream.wrongKey ? untrustedKeys.privateKey : keys.privateKey);
      return json(res, { token_type: "Bearer", access_token: "fixture-access-token", id_token: token });
    }
    if (url.pathname.startsWith("/api/")) {
      assert.equal(req.method, "GET");
      if (req.headers.authorization === "Bearer revoked-token") return res.writeHead(401).end();
      assert.equal(req.headers.authorization, "Bearer " + env.SOLIDTIME_TOKEN);
      upstream.reads.push(url.pathname);
      if (upstream.fail) return res.writeHead(503).end(env.SOLIDTIME_TOKEN);
      if (url.pathname === "/api/users/me") return json(res, { data: { id: upstream.user } });
      if (url.pathname === "/api/users/me/memberships") {
        const hold = nextMembershipRead;
        nextMembershipRead = undefined;
        await hold?.();
        return json(res, { data: organizations.map(id => ({ organization: { id }, id: upstream.member })) });
      }
      const selected = organizations.find(id => url.pathname.startsWith("/api/organizations/" + id + "/"));
      if (url.pathname === "/api/organizations/" + selected + "/time-entries") {
        assert.equal(url.searchParams.get("member_id"), upstream.organizationEntries ? null : upstream.member);
        // Reports read one period while they hold their locks. A test can act right before and right after the snapshot.
        const from = url.searchParams.get("start"), until = url.searchParams.get("end"), hook = from ? upstream.entriesRead : undefined;
        await hook?.("before", from!);
        const data = upstream.entries.filter(entry => (!from || entry.start >= from) && (!until || entry.start < until)).map(entry => ({ organization_id: selected, user_id: upstream.user, ...entry }));
        await hook?.("after", from!);
        const offset = Number(url.searchParams.get("offset")), limit = Number(url.searchParams.get("limit"));
        return json(res, { data: data.slice(offset, offset + limit), meta: { total: data.length } });
      }
      if (url.pathname === "/api/organizations/" + selected + "/clients") {
        return json(res, { data: upstream.clients,
          meta: { current_page: 1, last_page: 1, per_page: 50, total: upstream.clients.length } });
      }
      if (url.pathname === "/api/organizations/" + selected + "/projects") {
        const data = [{ id: projectId, name: selected === otherOrganization ? "Example project B" : "Example project A",
          is_archived: false, is_billable: true, client_id: null }, ...upstream.extraProjects];
        return json(res, { data, meta: { current_page: 1, last_page: 1, per_page: 50, total: data.length } });
      }
    }
    return res.writeHead(404).end();
  }
  provider.on("request", (req, res) => {
    void respond(req, res).catch(() => res.writeHead(500).end("Fixture request failed"));
  });
  return { web, provider, origin, issuer, env, upstream, certFile, holdMembership, workloadCredentials };
}
