import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { readSolidtime } from "../solidtime/index.ts";

const uuid = (n: number) => `abcd0000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const organizationId = uuid(1);
const userId = uuid(2);
const memberId = uuid(3);
const token = "example-read-token";
const api = "/api/v1/";
const org = `${api}organizations/${organizationId}/`;
const memberships = [
  { id: uuid(4), organization: { id: uuid(5), name: "Example B" } },
  { id: memberId, organization: { id: organizationId, name: "Example A" } },
];

function timeEntry(n: number) {
  return {
    id: uuid(1000 + n), organization_id: organizationId, user_id: userId,
    project_id: n === 2 ? null : uuid(21), type: n === 1 ? "break" : "work",
    start: "2025-12-01T09:00:00Z", end: n === 2 ? null : "2025-12-01T10:00:00Z",
    description: "Example note", billable: n === 0,
  };
}

function page(data: unknown[], current_page: number, total: number) {
  return { data, meta: { current_page, last_page: Math.max(1, total), per_page: 1, total } };
}

function example(url: URL): unknown {
  if (url.pathname === api + "users/me") return { data: { id: userId, email: "sample@example.test" } };
  if (url.pathname === api + "users/me/memberships") return { data: memberships };
  const n = Number(url.searchParams.get("page"));
  const archived = n === 2;
  if (url.pathname === org + "clients") {
    return page([{ id: uuid(10 + n), name: `Client ${n}`, is_archived: archived }], n, 2);
  }
  if (url.pathname === org + "projects") {
    return page([{ id: uuid(20 + n), name: `Project ${n}`, client_id: archived ? null : uuid(11),
      is_archived: archived, is_billable: false }], n, 2);
  }
  if (url.pathname === org + "time-entries") {
    const offset = Number(url.searchParams.get("offset"));
    const limit = Number(url.searchParams.get("limit"));
    const all = Array.from({ length: 102 }, (_, i) => {
      const { billable, ...row } = timeEntry(i);
      if (i === 2) return row;
      return { ...row, billable: i === 3 ? null : billable };
    });
    return { data: all.slice(offset, offset + limit), meta: { total: all.length } };
  }
  throw new Error("Unexpected request path");
}

type Reply = (url: URL, response: ServerResponse) => unknown;

async function mockApi(t: TestContext, reply: Reply = example) {
  const calls: { method?: string; url: URL; authenticated: boolean }[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    calls.push({ method: req.method, url, authenticated: req.headers.authorization === `Bearer ${token}` });
    const result = reply(url, res);
    if (!res.writableEnded) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(result));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const apiBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${api}`;
  return { calls, config: { apiBaseUrl, organizationId, token } };
}

test("reads the selected membership and every page, including archived and running records", async t => {
  const { config, calls } = await mockApi(t);
  const result = await readSolidtime({ ...config, organizationId: organizationId.toUpperCase() });
  assert.deepEqual(calls.map(c => [c.method, c.url.pathname, Object.fromEntries(c.url.searchParams)]), [
    ["GET", api + "users/me", {}], ["GET", api + "users/me/memberships", {}],
    ...["clients", "projects"].flatMap(kind => ["1", "2"].map(page =>
      ["GET", org + kind, { archived: "all", page }])),
    ...["0", "100"].map(offset => ["GET", org + "time-entries", { member_id: memberId, limit: "100", offset }]),
  ]);
  assert.ok(calls.every(c => c.authenticated && !c.url.href.includes(token)));
  assert.deepEqual([result.organizationId, result.userId, result.memberId], [organizationId, userId, memberId]);
  assert.deepEqual(result.clients, [
    { id: uuid(11), name: "Client 1", archived: false }, { id: uuid(12), name: "Client 2", archived: true },
  ]);
  assert.deepEqual(result.projects.map(p => [p.id, p.clientId, p.archived, p.defaultBillable]), [
    [uuid(21), uuid(11), false, false], [uuid(22), null, true, false],
  ]);
  assert.deepEqual(result.entries.map(e => e.id), Array.from({ length: 102 }, (_, i) => uuid(1000 + i)));
  assert.ok(result.entries.every(e => e.memberId === memberId));
  assert.deepEqual(result.entries.slice(0, 4).map(e => [e.kind, e.billable]), [
    ["work", true], ["break", false], ["work", null], ["work", null],
  ]);
  assert.deepEqual(result.entries[2], {
    id: uuid(1002), memberId, projectId: null, kind: "work", start: "2025-12-01T09:00:00Z", end: null, billable: null,
  });
  assert.doesNotMatch(JSON.stringify(result), /example-read-token|sample@example\.test|Example note/);
});

test("empty collections are a completed read", async t => {
  const { config, calls } = await mockApi(t, url => {
    if (url.pathname.startsWith(org)) {
      return url.pathname.endsWith("/time-entries") ? { data: [], meta: { total: 0 } } : page([], 1, 0);
    }
    return example(url);
  });
  assert.deepEqual(await readSolidtime(config), { organizationId, userId, memberId, clients: [], projects: [], entries: [] });
  assert.equal(calls.length, 5);
});

test("an unknown or ambiguous identity stops collection requests", async t => {
  const invalid = [
    ["users/me", { data: {} }],
    ["users/me/memberships", { data: [] }],
    ["users/me/memberships", { data: memberships, meta: { total: 3 } }],
    ["users/me/memberships", { data: [memberships[0]] }],
    ["users/me/memberships", { data: [...memberships, { ...memberships[1], id: uuid(9) }] }],
    ["users/me/memberships", { data: [{ organization: { id: organizationId } }] }],
  ] as const;
  for (const [path, body] of invalid) {
    const { config, calls } = await mockApi(t, url => url.pathname === api + path ? body : example(url));
    await assert.rejects(readSolidtime(config));
    assert.ok(calls.every(c => !c.url.pathname.startsWith(org)));
  }
});

test("rejects missing, repeated or inconsistent pages without returning a partial read", async t => {
  const catalogRow = { id: uuid(12), name: "Client 2", is_archived: true };
  const secondEntries = [timeEntry(100), timeEntry(101)];
  const invalid: [string, unknown][] = [
    ["clients", page([], 2, 2)],
    ["clients", page([catalogRow], 3, 2)],
    ["clients", page([{ ...catalogRow, id: uuid(11) }], 2, 2)],
    ["projects", page([], 2, 1)],
    ["projects", { data: [], meta: {} }],
    ["time-entries", { data: [], meta: { total: 102 } }],
    ["time-entries", { data: [secondEntries[0]], meta: { total: 101 } }],
    ["time-entries", { data: [timeEntry(0), secondEntries[1]], meta: { total: 102 } }],
    ["time-entries", { data: secondEntries }],
  ];
  for (const [kind, body] of invalid) {
    const { config } = await mockApi(t, url => {
      const later = url.searchParams.get("page") === "2" || url.searchParams.get("offset") === "100";
      return url.pathname === org + kind && later ? body : example(url);
    });
    await assert.rejects(readSolidtime(config), /Incomplete or invalid/);
  }
});

test("rejects rows outside the authenticated scope and malformed entries", async t => {
  for (const change of [
    { user_id: uuid(8) }, { user_id: undefined }, { organization_id: uuid(5) },
    { billable: "false" }, { type: undefined }, { start: "2025-02-30T09:00:00Z" }, { end: undefined },
  ]) {
    const { config } = await mockApi(t, url => url.pathname.endsWith("/time-entries")
      ? { data: [{ ...timeEntry(0), ...change }], meta: { total: 1 } } : example(url));
    await assert.rejects(readSolidtime(config));
  }
});

test("pins all requests to the configured API and sanitizes failures", async t => {
  const log = (["log", "info", "warn", "error", "debug"] as const).map(key =>
    t.mock.method(console, key, () => {}));
  const trap = await mockApi(t);
  const unexpected = trap.config.apiBaseUrl;
  const linked = await mockApi(t, url => {
    const body = example(url) as object;
    return url.searchParams.has("page") ? { ...body, links: { next: unexpected } } : body;
  });
  await readSolidtime(linked.config);
  for (const fail of [
    (res: ServerResponse) => res.writeHead(307, { Location: unexpected }).end(),
    (res: ServerResponse) => res.writeHead(503).end(token),
    (res: ServerResponse) => res.end(`invalid json ${token}`),
    (res: ServerResponse) => res.end(JSON.stringify(page([{ id: uuid(12), name: token, is_archived: true }], 2, 2))),
  ]) {
    const { config } = await mockApi(t, (url, res) =>
      url.pathname === org + "clients" && url.searchParams.get("page") === "2" ? fail(res) : example(url));
    await assert.rejects(readSolidtime(config), (err: Error) => {
      assert.ok(!String(err.stack).includes(token) && !err.cause);
      return true;
    });
  }
  // Reject unsafe configuration before any request (including paths derived from organization IDs).
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected request"); });
  for (const apiBaseUrl of ["http://example.test/api/v1/", `https://u:${token}@example.test/`, unexpected + "?key=" + token]) {
    await assert.rejects(readSolidtime({ ...trap.config, apiBaseUrl }), { message: "Invalid solidtime connection" });
  }
  await assert.rejects(readSolidtime({ ...trap.config, organizationId: "../unknown" }));
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(trap.calls, []);
  assert.ok(log.every(spy => spy.mock.callCount() === 0));
});
