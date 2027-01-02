import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Temporal } from "@js-temporal/polyfill";
import { createApp } from "@project-management/core-server";
import { getRequestListener } from "@hono/node-server";
import { hang, reached } from "./databases.mjs";
import { extensionDatabase } from "./extension-database.mjs";
import { clientId, organization, ownerFixture, projectId } from "./owner-fixture.ts";
import { ownerHttp } from "./owner-http.mjs";

export { clientId as clientA, projectId as projectA } from "./owner-fixture.ts";
export const clientB = "00000000-0000-4000-8000-000000000008";
export const projectB = "00000000-0000-4000-8000-000000000016";
export const extensionId = "report-example";

// Materials expire after 120 days, so the synthetic month is always the previous one.
const now = Temporal.Now.zonedDateTimeISO("Asia/Tokyo").toPlainDate();
export const month = now.with({ day: 1 }).subtract({ months: 1 }).toString().slice(0, 7);
export const day = month + "-15";
export const at = (date, time) => new Date(`${date}T${time}:00+09:00`).toISOString().replace(".000Z", "Z");
export const hash = text => createHash("sha256").update(text).digest("hex");

/** A material whose ID, like a real one, depends on the record and not on the device. */
export const material = (record, text, extra = {}) => ({ materialId: hash(record), workspace: "app-a", at: at(day, "10:00"), kind: "request",
  session: hash("session-1"), text, ...extra });
export const report = body => `<REPORT>\n${body}\n</REPORT>\n`;

const migrations = ["projects/001_project_history.sql", "sync/001_device_events.sql", "sync/002_candidate_scope.sql", "sync/003_device_pairing.sql",
  "reports/001_report_drafts.sql", "reports/002_report_revisions.sql", "reports/003_report_generation.sql", "reports/004_report_finishing.sql"];

/** Sets the clock of reports, which goes on from there. It is one function in the database, whatever the servers believe. */
export const setClock = (pool, now) => pool.query(`CREATE OR REPLACE FUNCTION public.report_clock() RETURNS timestamptz LANGUAGE sql VOLATILE
  AS $$ SELECT clock_timestamp() + interval '${now ? (now.getTime() - Date.now()) / 1000 : 0} seconds' $$`);

/** Two synthetic companies with a project each, one report extension, and the owner signed in. */
export async function generationFixture(t, { reports = {}, timing = { tickMs: 3_600_000 }, before, enable = true, serve = app => app, env: extra = {}, now: moment, database = url => url.href } = {}) {
  const { pool, url } = await extensionDatabase(t);
  for (const migration of migrations) {
    if (migration.endsWith("003_report_generation.sql")) await before?.(pool);
    await pool.query(await readFile(new URL("../" + migration, import.meta.url), "utf8"));
  }
  if (moment) await setClock(pool, moment);
  const fixture = await ownerFixture(t, [organization]);
  const { env, origin, web, upstream } = fixture;
  upstream.entries = [];
  upstream.clients[0].name = "架空A社";
  upstream.clients.push({ ...upstream.clients[0], id: clientB, name: "架空B社" });
  upstream.extraProjects.push({ id: projectB, name: "B社の案件", is_archived: false, is_billable: true, client_id: null });
  const offered = { months: () => [month, now.toString().slice(0, 7)], ...reports };
  const config = { installed: [{ name: "作業報告", reports: offered, grants: () => [], extension: { id: extensionId, apiVersion: 1, handlers: {} } }],
    readMonth: () => undefined };
  const address = await database(url);
  const stopped = new AbortController();
  t.after(() => stopped.abort());
  const servers = [];
  const start = (overrides = timing) => {
    const ended = new AbortController(), counts = [];
    let busy = 0;
    servers.push({ counts, stop: () => ended.abort(), busy: () => busy, ticks: overrides.tickMs < 1000 });
    // The limit for the time record service is a matter of its own test. Elsewhere a slow machine must not reach it.
    return launch({ readLimitMs: hang, ...overrides, signal: AbortSignal.any([stopped.signal, ended.signal]), watch(step, steps) {
      counts.length ||= steps;
      busy++;
      return () => { busy--; counts[step] = (counts[step] ?? 0) + 1; };
    } });
  };
  const launch = overrides => serve(createApp({ ...env, ...extra, CONTRACT_DATABASE_URL: address }, undefined, config, undefined, undefined, overrides));
  const first = start();
  let app = first;
  web.on("request", getRequestListener(request => app.fetch(request)));
  const { login, request } = ownerHttp(origin);
  await login();
  assert.equal((await request("/v1/settings", "PUT", { organizationId: organization })).status, 200);
  const { scope } = await (await request("/v1/projects")).json();
  async function membership(project, changes) {
    await pool.query(`INSERT INTO project_history (connection_id,organization_id,member_id,user_id,project_id,version,changes)
      VALUES ($1,$2,$3,$4,$5,1,$6) ON CONFLICT (connection_id,organization_id,member_id,user_id,project_id) DO UPDATE SET changes=excluded.changes`,
    [scope.connectionId, scope.organizationId, scope.memberId, scope.userId, project, JSON.stringify(changes)]);
  }
  await membership(projectId, { "2020-01-01": clientId });
  await membership(projectB, { "2020-01-01": clientB });

  async function view(client) {
    const response = await request("/v1/extensions?clientId=" + client);
    return { headers: { "Extension-View-Scope": response.headers.get("Extension-View-Scope") }, version: (await response.json()).extensions[0].version };
  }
  async function toggle(client, enabled) {
    const { headers, version } = await view(client);
    assert.equal((await request(`/v1/extensions/${client}/${extensionId}`, "PUT", { enabled, version }, headers)).status, 204);
  }
  if (enable) for (const client of [clientId, clientB]) await toggle(client, true);

  const path = (client, period) => `/v1/reports/${client}/${extensionId}/${period}`;
  async function draft(client, period, method = "ai", id = crypto.randomUUID()) {
    const { headers, version } = await view(client);
    const response = await request(path(client, period), "POST", { id, settingVersion: version, method }, headers);
    assert.equal(response.status, 202);
    return id;
  }
  async function jobs(client, period) {
    const { headers } = await view(client);
    const response = await request(path(client, period), "GET", undefined, headers);
    assert.equal(response.status, 200);
    return (await response.json()).jobs;
  }
  const job = async (client, period, id) => (await jobs(client, period)).find(row => row.id === id);
  /** Waits for what the server does on its own after a response. */
  const until = (read, accept = Boolean) => reached(read, accept, async () => {
    const { rows } = await pool.query("SELECT * FROM report_jobs");
    const { rows: outages } = await pool.query("SELECT * FROM report_outages");
    const { rows: runs } = await pool.query("SELECT id,job_id,device_id,state,error FROM report_runs");
    return JSON.stringify({ jobs: rows.map(({ basis, summary, report_versions, scope, ...row }) => row), outages, runs });
  });
  const settled = (client, period, id) => until(() => job(client, period, id), row => row.state !== "pending");
  async function act(client, period, id, path_, value) {
    const { headers, version } = await view(client);
    return request(`${path(client, period)}/${id}${path_}`, value ? "POST" : "GET", value, { ...headers, "Extension-Setting-Version": String(version) });
  }
  async function assign(workspace, project, excluded = false) {
    const { workspaces } = await (await request("/v1/workspaces")).json();
    const version = workspaces.find(row => row.workspace === workspace)?.version ?? 0;
    assert.equal((await request("/v1/workspaces", "PUT", { workspace, projectId: project, excluded, version })).status, 200);
  }

  /** Registers through the public endpoints, as the app does, and reports time in each workspace once. */
  async function device(name, workspaces = ["app-a", "app-b"]) {
    const { code } = await (await request("/v1/devices/pairings", "POST", {})).json();
    const credential = randomBytes(32).toString("base64url");
    const send = (path, value) => fetch(origin + path, { method: "POST", body: typeof value === "string" ? value : JSON.stringify(value),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + credential } });
    const registered = await send("/v1/device-registrations", { protocolVersion: 2, code, credentialSha256: hash(credential), name, platform: "windows" });
    assert.equal(registered.status, 201);
    const { deviceId, number } = await registered.json();
    const base = { protocolVersion: 2, deviceId };
    const events = workspaces.map((workspace, i) => ({ eventId: "e" + i, position: i + 1, start: at(day, "09:00"), end: at(day, "09:10"), workspace }));
    assert.equal((await send("/v1/device-events", { ...base, events })).status, 200);
    return {
      deviceId, number, base, send, authorization: "Bearer " + credential,
      async materials(...items) {
        const response = await send("/v1/device-materials", { ...base, items });
        assert.equal(response.status, 200);
        return (await response.json()).accepted;
      },
      async claim(providers = ["claude", "codex"]) {
        const response = await send("/v1/device-generation/claim", { ...base, providers });
        if (response.status === 204) return null;
        assert.equal(response.status, 200);
        return response.json();
      },
      heartbeat: async run => (await send(`/v1/device-generation/${run.jobId}/heartbeat`, { ...base, lease: run.lease })).status,
      result: async (run, value) => (await send(`/v1/device-generation/${run.jobId}/result`, { ...base, lease: run.lease, ...value })).status,
      revoke: () => request(`/v1/devices/${deviceId}/revoke`, "POST", {}),
    };
  }
  return { ...fixture, url, ca: await readFile(fixture.certFile, "utf8"), pool, offered, request, view, toggle, draft, jobs, job, settled, until, act, assign, membership, device, path, login,
    clock: date => setClock(pool, date),
    /** Waits until each server has gone through all of its background work once more from now on. */
    async worked() {
      const before = servers.filter(server => server.ticks).map(({ counts }) => [counts, [...counts]]);
      await reached(() => before.every(([counts, earlier]) => counts.length && Array.from(counts).every((count = 0, step) => count >= (earlier[step] ?? 0) + 2)));
    },
    /** Stops the servers that were started later than the first one, and waits until nothing of them is left. */
    async alone() {
      const later = servers.splice(1);
      for (const server of later) { server.stop(); await reached(() => !server.busy()); }
      app = first;
      if (later.length) await login();
    },
    restart(overrides) { app = start(overrides); } };
}
