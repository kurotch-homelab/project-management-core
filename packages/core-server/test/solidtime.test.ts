import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createSolidtimeTimeEntry, readSolidtime, readSolidtimeCatalog, findLongEntries, readSolidtimeMaterials, SolidtimeRefusal } from "../solidtime/index.ts";
import { readProjectCatalog, projectDirectory } from "../projects/index.ts";
import { findUnregisteredTime } from "../../domain/candidates/index.ts";
import { summarizeBillableTime } from "../../domain/time/index.ts";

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
  // Rows 99 and 100 have the same start on opposite sides of the page boundary.
  const minutesAgo = n === 100 ? 99 : n;
  const startMs = Date.UTC(2025, 11, 1, 12) - minutesAgo * 60_000;
  const durationMs = n === 99 ? 0 : 60_000;
  const timestamp = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
  return {
    id: uuid(n === 0 ? 1101 : 999 + n), organization_id: organizationId, user_id: userId,
    project_id: n === 1 || n === 2 ? null : uuid(21), type: n === 1 ? "break" : "work",
    start: timestamp(startMs), end: n === 0 ? null : timestamp(startMs + durationMs),
    description: "Example note", billable: n === 0 || n === 99,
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
  assert.deepEqual(result.entries.map(e => e.id), [uuid(1101), ...Array.from({ length: 101 }, (_, i) => uuid(1000 + i))]);
  assert.ok(result.entries.every(e => e.memberId === memberId));
  assert.deepEqual(result.entries.slice(0, 4).map(e => [e.kind, e.billable]), [
    ["work", true], ["break", false], ["work", null], ["work", null],
  ]);
  assert.equal(result.entries[0].end, null);
  assert.equal(result.entries[1].projectId, null);
  assert.deepEqual(result.entries.slice(98).map(e => [e.id, e.start]), [
    [uuid(1097), "2025-12-01T10:22:00Z"], [uuid(1098), "2025-12-01T10:21:00Z"],
    [uuid(1099), "2025-12-01T10:21:00Z"], [uuid(1100), "2025-12-01T10:19:00Z"],
  ]);
  assert.deepEqual(result.entries[99], {
    id: uuid(1098), memberId, projectId: uuid(21), kind: "work",
    start: "2025-12-01T10:21:00Z", end: "2025-12-01T10:21:00Z", billable: true,
  });
  assert.doesNotMatch(JSON.stringify(result), /example-read-token|sample@example\.test|Example note/);
});

test("organization reads sum overlapping accounts across pages and cover all registered intervals", async t => {
  const at = (minute: string) => `2025-12-01T09:${minute}:00Z`;
  const asOf = "2025-12-01T10:00:00Z";
  const other = { user_id: uuid(44), member_id: uuid(45) };
  const row = (n: number, start: string, end: string | null) => ({
    ...timeEntry(4), id: uuid(n), start: at(start), end: end && at(end), billable: true,
  });
  const data = [
    { ...row(1, "50", null), ...other },
    { ...row(2, "40", "45"), ...other, type: "break" },
    { ...row(3, "30", "35"), ...other, billable: false },
    ...Array.from({ length: 96 }, (_, i) => row(i + 4, "25", "25")),
    row(100, "10", "20"), { ...row(101, "05", "15"), ...other },
  ];
  const { config, calls } = await mockApi(t, url => {
    if (url.pathname !== org + "time-entries") return example(url);
    const offset = Number(url.searchParams.get("offset"));
    return { data: data.slice(offset, offset + 100), meta: { total: data.length } };
  });
  const connection = { ...config, expectedUserId: userId, entryScope: "organization" as const };
  const read = await readSolidtime(connection);
  const context = { memberId, organizationId, connectionId: "example", asOf, timeZone: "UTC", weekStartsOn: "monday" as const };
  assert.equal(read.entries.length, 101);
  assert.equal(summarizeBillableTime(context, read.calculationEntries).month.actualSeconds, 1800);
  assert.equal(findUnregisteredTime(context, [{ start: at("00"), end: asOf }], read.calculationEntries).seconds, 1500);
  const report = await readSolidtimeMaterials(connection);
  assert.deepEqual(report.materials.map(item => item.start), [at("10"), at("05")]);
  assert.deepEqual(calls.filter(c => c.url.pathname === org + "time-entries").map(c => Object.fromEntries(c.url.searchParams)),
    ["0", "100", "0", "100"].map(offset => ({ offset, limit: "100" })));
});

test("organization readers reject forbidden or invalid rows without a member retry", async t => {
  for (const failure of [403, { organization_id: uuid(5) }, { user_id: undefined }, { user_id: "invalid" }] as const) {
    const { config, calls } = await mockApi(t, (url, res) => {
      if (url.pathname !== org + "time-entries") return example(url);
      if (failure === 403) return res.writeHead(403).end();
      return { data: [{ ...timeEntry(4), ...failure }], meta: { total: 1 } };
    });
    const connection = { ...config, entryScope: "organization" as const };
    await assert.rejects(readSolidtime(connection));
    await assert.rejects(readSolidtimeMaterials(connection));
    const entries = calls.filter(c => c.url.pathname === org + "time-entries");
    assert.equal(entries.length, 2);
    assert.ok(entries.every(c => !c.url.searchParams.has("member_id")));
  }
});

test("a completed zero-second entry leaves candidates and billable seconds unchanged", async t => {
  const at = (time: string) => `2025-12-01T${time}:00Z`;
  const asOf = at("10:00");
  const activity = [{ start: at("09:00"), end: asOf }];
  const running = { ...timeEntry(0), start: at("09:50"), end: null };
  const nonbillable = { ...timeEntry(3), start: at("09:35"), end: at("09:40") };
  const rest = { ...timeEntry(1), start: at("09:25"), end: at("09:30") };
  const empty = { ...timeEntry(99), start: at("09:18"), end: at("09:18") };
  const work = { ...timeEntry(4), start: at("09:00"), end: at("09:10"), billable: true };

  async function read(data: ReturnType<typeof timeEntry>[]) {
    const { config } = await mockApi(t, url => url.pathname === org + "time-entries"
      ? { data, meta: { total: data.length } } : example(url));
    return readSolidtime(config);
  }
  const baseline = await read([running, nonbillable, rest, work]);
  const withEmpty = await read([running, nonbillable, rest, empty, work]);
  assert.deepEqual(withEmpty.entries.map(e => e.id), [running.id, nonbillable.id, rest.id, empty.id, work.id]);
  assert.deepEqual(withEmpty.calculationEntries, baseline.entries);

  for (const { memberId, calculationEntries } of [baseline, withEmpty]) {
    assert.deepEqual(findUnregisteredTime({ memberId, asOf }, activity, calculationEntries), {
      intervals: [
        { start: at("09:10"), end: at("09:25") },
        { start: at("09:30"), end: at("09:35") },
        { start: at("09:40"), end: at("09:50") },
      ],
      seconds: 1800,
    });
    const billableSeconds = calculationEntries.filter(e => e.kind === "work" && e.billable === true)
      .reduce((sum, e) => sum + (Date.parse(e.end ?? asOf) - Date.parse(e.start)) / 1000, 0);
    assert.equal(billableSeconds, 1200);
  }
});

test("empty collections are a completed read", async t => {
  const { config, calls } = await mockApi(t, url => {
    if (url.pathname.startsWith(org)) {
      return url.pathname.endsWith("/time-entries") ? { data: [], meta: { total: 0 } } : page([], 1, 0);
    }
    return example(url);
  });
  assert.deepEqual(await readSolidtime(config), {
    organizationId, userId, memberId, clients: [], projects: [], entries: [], calculationEntries: [],
  });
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
    await assert.rejects(readSolidtimeCatalog(config));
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
    ["time-entries", { data: [timeEntry(99), secondEntries[1]], meta: { total: 102 } }],
    ["time-entries", { data: secondEntries }],
  ];
  for (const [kind, body] of invalid) {
    const { config } = await mockApi(t, url => {
      const later = url.searchParams.get("page") === "2" || url.searchParams.get("offset") === "100";
      return url.pathname === org + kind && later ? body : example(url);
    });
    await assert.rejects(readSolidtime(config), /Incomplete or invalid/);
    if (kind !== "time-entries") await assert.rejects(readSolidtimeCatalog(config), /Incomplete or invalid/);
  }
});

test("rejects rows outside the authenticated scope and malformed entries", async t => {
  for (const change of [
    { user_id: uuid(8) }, { user_id: undefined }, { organization_id: uuid(5) },
    { billable: "false" }, { type: undefined }, { start: "2025-02-30T09:00:00Z" }, { end: undefined },
    { end: "2025-12-01T11:59:59Z" },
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

test("project directory reads every catalog page even when time entries are unavailable", async t => {
  const { config, calls } = await mockApi(t, (url, res) =>
    url.pathname === org + "time-entries" ? res.writeHead(503).end() : example(url));
  const connectionId = "demo-connection";
  const catalog = await readProjectCatalog({ ...config, connectionId });
  const scope = { connectionId, memberId, organizationId, userId };
  const oldClient = uuid(12);
  const directory = await projectDirectory({ scope, catalog, timeZone: "Asia/Tokyo", asOf: "2025-12-01T15:00:00Z",
    store: {
      async list(owner) {
        assert.deepEqual(owner, scope);
        return [{ projectId: uuid(21), version: 1, changes: { "2025-11-01": oldClient } }];
      },
      async confirm() { throw new Error("Import must not save changes"); },
    },
  });
  assert.equal(directory.localDate, "2025-12-02");
  assert.equal(directory.projects[0].observedClientId, uuid(11));
  assert.equal(directory.projects[0].periods[0].clientId, oldClient);
  assert.equal(directory.projects[1].archived, true);
  assert.deepEqual(directory.projects[1].periods, []);
  assert.ok(calls.every(c => c.method === "GET" && c.authenticated));
  assert.deepEqual(calls.map(c => [c.url.pathname, c.url.searchParams.get("page")]), [
    [api + "users/me", null], [api + "users/me/memberships", null],
    [org + "clients", "1"], [org + "clients", "2"], [org + "projects", "1"], [org + "projects", "2"],
  ]);
  assert.deepEqual(directory.clients.map(c => c.id), [uuid(11), uuid(12)]);
});

test("full reads reject a time-entry failure after a successful first page", async t => {
  const { config, calls } = await mockApi(t, (url, res) =>
    url.pathname === org + "time-entries" && url.searchParams.get("offset") === "100"
      ? res.writeHead(503).end() : example(url));
  await assert.rejects(readSolidtime(config), /Unable to read from solidtime/);
  assert.deepEqual(calls.filter(c => c.url.pathname === org + "time-entries")
    .map(c => c.url.searchParams.get("offset")), ["0", "100"]);
});

test("report material keeps only completed billable work with its own description", async t => {
  const at = (time: string) => `2025-12-01T${time}:00Z`;
  const base = { ...timeEntry(4), billable: true };
  const data = [
    { ...base, id: uuid(501), start: at("09:00"), end: at("09:10"), description: "設計レビュー" },
    { ...base, id: uuid(502), start: at("09:10"), end: at("09:20"), billable: false, description: "請求対象外" },
    { ...base, id: uuid(503), start: at("09:20"), end: null, description: "実行中" },
    { ...base, id: uuid(504), start: at("09:30"), end: at("09:30"), description: "長さ0" },
    { ...base, id: uuid(505), start: at("09:40"), end: at("09:50"), description: "   " },
    { ...base, id: uuid(506), start: at("09:50"), end: at("10:00"), description: null },
    { ...base, id: uuid(507), start: at("10:00"), end: at("10:10"), project_id: null, description: "案件なし" },
    { ...timeEntry(1), id: uuid(508), start: at("10:10"), end: at("10:20"), billable: true, description: "休憩" },
  ];
  const { config } = await mockApi(t, url => url.pathname === org + "time-entries"
    ? { data, meta: { total: data.length } } : example(url));
  const read = await readSolidtimeMaterials(config);
  assert.deepEqual({ organizationId: read.organizationId, userId: read.userId, memberId: read.memberId },
    { organizationId, userId, memberId });
  assert.deepEqual(read.materials, [{ id: uuid(501), projectId: uuid(21), start: at("09:00"), end: at("09:10"), text: "設計レビュー" }]);

  for (const description of [42, token + " leaked"]) {
    const { config: invalid } = await mockApi(t, url => url.pathname === org + "time-entries"
      ? { data: [{ ...data[0], description }], meta: { total: 1 } } : example(url));
    await assert.rejects(readSolidtimeMaterials(invalid), /Incomplete or invalid/);
  }
});

test("a period is read from ranges, in pages, and long entries are found by their end", async t => {
  const at = (day: string) => `2025-${day}T00:00:00Z`;
  const base = { ...timeEntry(4), billable: true, description: null as string | null };
  const many = Array.from({ length: 1203 }, (_, i) => ({ ...base, id: uuid(2000 + i), start: new Date(Date.parse(at("12-10")) + i * 60_000).toISOString().replace(".000Z", "Z"),
    end: new Date(Date.parse(at("12-10")) + (i + 1) * 60_000).toISOString().replace(".000Z", "Z") }));
  const long = { ...base, id: uuid(3500), start: at("11-20"), end: at("12-11"), description: "長い作業" };
  const data = [...many, long, { ...base, id: uuid(3501), start: at("11-21"), end: at("12-09") }, { ...base, id: uuid(3502), start: at("11-22"), end: null }];
  const grow = { at: 0 };
  const { config, calls } = await mockApi(t, url => {
    if (url.pathname !== org + "time-entries") return example(url);
    const [start, end] = [url.searchParams.get("start") ?? "", url.searchParams.get("end")!];
    const found = data.filter(row => row.start >= start && row.start < end), offset = Number(url.searchParams.get("offset"));
    return { data: found.slice(offset, offset + Number(url.searchParams.get("limit"))), meta: { total: found.length + (offset && grow.at) } };
  });
  assert.deepEqual(await findLongEntries(config, at("12-03"), at("12-10")), [long.start]);
  calls.length = 0;
  const read = await readSolidtimeMaterials(config, [{ start: at("12-03"), end: at("12-12") }, { start: long.start, end: "2025-11-20T00:00:01Z" }, { start: long.start, end: "2025-11-20T00:00:01Z" }]);
  assert.deepEqual([read.work.length, read.materials.map(row => row.text)], [1204, ["長い作業"]]);
  assert.deepEqual(calls.filter(c => c.url.pathname === org + "time-entries" && c.url.searchParams.get("start") === at("12-03")).map(c => Number(c.url.searchParams.get("offset"))).sort((a, b) => a - b), [0, 500, 1000]);
  // A page that no longer fits the first one cannot be trusted.
  grow.at = 1;
  await assert.rejects(readSolidtimeMaterials(config, [{ start: at("12-03"), end: at("12-12") }]), /Incomplete or invalid/);
});

test("creates one billable work entry for the selected member and classifies failures", async t => {
  const projectId = uuid(21), start = "2025-12-01T09:00:00Z", end = "2025-12-01T10:30:00Z";
  let mode = "created";
  const received: unknown[] = [];
  const { config, calls } = await mockApi(t, (url, res) => {
    if (url.pathname !== org + "time-entries" || calls.at(-1)?.method !== "POST") return example(url);
    if (mode === "refused") { res.statusCode = 422; return { message: "The given data was invalid." }; }
    if (mode === "unauthorized") { res.statusCode = 401; return { message: "Unauthenticated." }; }
    if (mode === "failed") { res.statusCode = 502; return {}; }
    res.statusCode = 201;
    const created = { id: uuid(3001), organization_id: organizationId, user_id: mode === "otherUser" ? uuid(44) : userId, member_id: memberId,
      project_id: mode === "other" ? uuid(22) : projectId, type: "work", start, end, billable: true, description: null };
    return { data: created };
  });
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (init?.method === "POST") received.push(JSON.parse(String(init.body)));
    return original(input, init);
  };
  t.after(() => { globalThis.fetch = original; });
  assert.equal(await createSolidtimeTimeEntry(config, { memberId, projectId, start, end }), uuid(3001));
  assert.deepEqual(received, [{ member_id: memberId, project_id: projectId, start, end, billable: true, description: null, tags: [] }]);
  const organization = { ...config, entryScope: "organization" as const };
  mode = "otherUser";
  await assert.rejects(createSolidtimeTimeEntry(organization, { memberId, projectId, start, end }), /Unable to confirm/);
  assert.deepEqual(received[1], received[0]);
  assert.ok(calls.filter(c => c.method === "POST").every(c => c.authenticated && c.url.pathname === org + "time-entries"));
  mode = "refused";
  await assert.rejects(createSolidtimeTimeEntry(config, { memberId, projectId, start, end }), SolidtimeRefusal);
  for (const unknown of ["failed", "other"]) {
    mode = unknown;
    await assert.rejects(createSolidtimeTimeEntry(config, { memberId, projectId, start, end }),
      error => !(error instanceof SolidtimeRefusal) && !String(error).includes(token));
  }
  // A 401 to the write itself is reported to the host as well; other refusals are not.
  let rejected = 0;
  const watched = { ...config, rejected: () => { rejected++; } };
  mode = "refused";
  await assert.rejects(createSolidtimeTimeEntry(watched, { memberId, projectId, start, end }), SolidtimeRefusal);
  assert.equal(rejected, 0);
  mode = "unauthorized";
  await assert.rejects(createSolidtimeTimeEntry(watched, { memberId, projectId, start, end }), SolidtimeRefusal);
  assert.equal(rejected, 1);
  mode = "created";
  const posts = calls.filter(c => c.method === "POST").length;
  await assert.rejects(createSolidtimeTimeEntry(organization, { memberId: uuid(4), projectId, start, end }));
  await assert.rejects(createSolidtimeTimeEntry(config, { memberId: uuid(4), projectId, start, end }));
  await assert.rejects(createSolidtimeTimeEntry(config, { memberId, projectId, start: end, end: start }));
  assert.equal(calls.filter(c => c.method === "POST").length, posts, "nothing is sent for another member or an empty interval");
});
