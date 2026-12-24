import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import test from "node:test";

async function server(t, { args = [], projects = false } = {}) {
  const child = spawn(process.execPath, ["apps/server/dist/main.js", ...args], {
    env: { ...process.env, PORT: "0", PROJECTS_DEMO: projects ? "1" : "0" }, stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = once(child, "exit");
  t.after(async () => { child.kill(); await closed; });
  const lines = createInterface({ input: child.stdout });
  const { value: origin } = await lines[Symbol.asyncIterator]().next();
  assert.match(origin ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  return path => new URL(path, origin);
}

const example = async path => JSON.parse(await readFile(new URL("../../../spec/v1/examples/" + path + ".json", import.meta.url)));
const put = (url, body) => fetch(url("/v1/monthly-contracts"), {
  method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
async function get(url, path, init) {
  const res = await fetch(url(path), init);
  assert.equal(res.status, 200);
  return res.json();
}

test("normal startup serves the Web and health without enabling the demo API", async t => {
  const url = await server(t);
  assert.equal(await (await fetch(url("/api/health"))).text(), "ok");
  assert.equal((await fetch(url("/"))).status, 200);
  const projects = await fetch(url("/v1/projects?demo=1"));
  assert.equal(projects.status, 503);
  assert.deepEqual(await projects.json(), { code: "unconnected" });
  for (const path of ["/v1/time-summary?demo", "/v1/monthly-contracts?month=2025-12&demo=1"]) {
    assert.equal((await fetch(url(path))).status, 404);
  }
  assert.equal((await put(url, await example("contracts/update"))).status, 404);
});

test("the standalone projects demo enables its own API without a database", async t => {
  const url = await server(t, { projects: true });
  assert.deepEqual(await get(url, "/v1/projects"), await example("projects/directory"));
  assert.equal((await fetch(url("/v1/time-summary"))).status, 404);
  assert.equal((await fetch(url("/v1/monthly-contracts?month=2025-12"))).status, 404);
});

test("two demo servers share versioned contracts in the disposable database", async t => {
  const args = ["--demo", process.env.PGHOST];
  const url = await server(t, { args });
  const projects = await fetch(url("/v1/projects"));
  assert.equal(projects.status, 503);
  assert.deepEqual(await projects.json(), { code: "unconnected" });
  const summary = "/v1/time-summary";
  const december = "/v1/monthly-contracts?month=2025-12";
  const november = "/v1/monthly-contracts?month=2025-11";
  const initial = await get(url, summary);
  const before = await get(url, december);
  const otherMonth = await get(url, november);
  assert.deepEqual(initial, await example("summary/response"));
  assert.deepEqual(before, await example("contracts/response"));
  assert.deepEqual(otherMonth.clients.map(c => [c.actual.seconds, c.forecast.status]), [[3600, "pastMonth"], [0, "pastMonth"]]);
  const otherScope = "&connectionId=other&organizationId=other&memberId=other";
  const headers = { "X-Member-Id": "other", "X-Organization-Id": "other", "X-Connection-Id": "other" };
  assert.deepEqual(await get(url, summary + "?" + otherScope.slice(1), { headers }), initial);
  assert.deepEqual(await get(url, december + otherScope, { headers }), before);
  const update = await example("contracts/update");
  const save = await put(url, update);
  assert.equal(save.status, 200);
  assert.deepEqual(await save.json(), await example("contracts/saved"));
  // Starting another process also checks that startup never overwrites the saved version.
  const peer = await server(t, { args, projects: true });
  assert.deepEqual(await get(peer, "/v1/projects"), await example("projects/directory"));
  const after = await get(peer, december);
  assert.deepEqual(after.clients[0], {
    ...before.clients[0], contract: { ...update, version: 2 }, neededToMinimumSeconds: 9 * 3600,
    forecast: { status: "within", seconds: 37 * 3600, differenceSeconds: 0 },
  });
  assert.deepEqual(after.clients[1], before.clients[1]);
  assert.deepEqual(await get(peer, summary), initial);
  assert.deepEqual(await get(peer, november), otherMonth);
  const stale = await put(peer, update);
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { code: "versionConflict" });

  for (const bad of [
    { ...update, minimumSeconds: update.maximumSeconds + 1 }, { ...update, minimumSeconds: 1.5 },
    { ...update, maximumSeconds: -1 }, { ...update, version: Number.MAX_SAFE_INTEGER },
    { ...update, version: 1.5 }, { ...update, clientId: "unknown" }, { ...update, month: "2025-13" },
    { ...update, memberId: "other" }, { ...update, organizationId: "other" }, { ...update, connectionId: "other" },
    { ...update, minimumSeconds: undefined }, { ...update, minimumSeconds: "37" }, [], null,
  ]) {
    const res = await put(peer, bad);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { code: "invalidInput" });
  }
  for (const query of ["", "?month=2025-12-01", "?month=2025-12&month=2026-01"]) {
    assert.equal((await fetch(url("/v1/monthly-contracts" + query))).status, 400);
  }
  for (const [type, body] of [["text/plain", JSON.stringify(update)], ["application/json", "{"]]) {
    const res = await fetch(url("/v1/monthly-contracts"), { method: "PUT", headers: { "content-type": type }, body });
    assert.equal(res.status, 400);
  }

  const create = { ...update, clientId: "b", month: "2026-01", version: 0 };
  for (const version of [0, 1]) {
    const responses = await Promise.all([url, peer].map((endpoint, i) =>
      put(endpoint, { ...create, minimumSeconds: i, version })));
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const winner = await responses.find(r => r.status === 200).json();
    const january = await get(url, "/v1/monthly-contracts?month=2026-01");
    assert.deepEqual(january.clients[1].contract, winner);
    assert.equal(winner.version, version + 1);
    assert.equal(january.clients[0].contract.version, 0);
  }
  assert.deepEqual(await get(peer, december), after);
  assert.deepEqual(await get(peer, november), otherMonth);
});
