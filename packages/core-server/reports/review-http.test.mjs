import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "@project-management/core-server";
import { clientId, organization, otherOrganization, ownerFixture } from "../test/owner-fixture.ts";
import { ownerHttp } from "../test/owner-http.mjs";
import { month, secondClient } from "../test/extension-fixture.mjs";
import { day, extensionId, other, reportFixture, target } from "../test/report-fixture.mjs";

test("reviewing, approving and exporting requires the current scope, original and revision", { timeout: 60_000 }, async t => {
  const { url, reports, clients, config, history, upgrade } = await reportFixture(t, { migrateReview: false });
  const { env, web, origin, upstream } = await ownerFixture(t, [organization, otherOrganization]);
  clients(upstream);
  web.on("request", getRequestListener(createApp({ ...env, CONTRACT_DATABASE_URL: url.href }, undefined, config).fetch));
  const { request, login } = ownerHttp(origin);
  await login();
  const select = id => request("/v1/settings", "PUT", { organizationId: id });
  assert.equal((await select(organization)).status, 200);
  await history((await (await request("/v1/projects")).json()).scope);
  const headers = async client => ({
    "Extension-View-Scope": (await request("/v1/extensions?clientId=" + client)).headers.get("Extension-View-Scope"),
    "Extension-Setting-Version": "1",
  });
  const a = await headers(clientId);
  const b = await headers(secondClient);
  const toggle = (client, enabled, version, h) => request("/v1/extensions/" + client + "/" + extensionId, "PUT", { enabled, version }, h);
  assert.equal((await toggle(clientId, true, 0, a)).status, 204);
  assert.equal((await toggle(secondClient, true, 0, b)).status, 204);
  const base = target + "/" + day;
  async function generate() {
    const id = crypto.randomUUID();
    assert.equal((await request(base, "POST", { id, settingVersion: 1 }, a)).status, 202);
    for (let i = 0; i < 100; i++) {
      const [job] = (await (await request(base + "?id=" + id, "GET", undefined, a)).json()).jobs;
      if (job.state === "completed") return id;
      await delay(20);
    }
    assert.fail("Original was not committed");
  }
  const id = await generate();
  await upgrade();
  const path = base + "/" + id;
  const get = (p = path, h = a) => request(p, "GET", undefined, h);
  const post = (change, p = path, h = a) => request(p, "POST", change, h);
  const download = (revision, p = path, h = a) => get(p + "/" + revision + "/markdown", h);
  const save = { action: "save", revision: 1, approved: false, body: "# 調査結果\n\n- 修正済み\n" };
  const approve = revision => ({ action: "approve", revision });
  const original = { revision: 1, body: "日報の作業", approvedAt: null };
  assert.deepEqual(await (await get()).json(), { current: true, originalVersion: 1, revisions: [original] });
  assert.equal((await download(1)).status, 409);
  assert.equal((await post({ ...approve(1), body: "未保存" })).status, 400);
  assert.equal((await post({ ...save, body: " " })).status, 400);
  assert.equal((await post(save, path, { ...a, Origin: "" })).status, 403);

  const grants = reports.months;
  let calls = 0;
  reports.months = (...args) => ++calls === 1 ? grants(...args) : [];
  assert.equal((await post(save)).status, 403);
  reports.months = grants;
  assert.equal((await (await get()).json()).revisions.length, 1);
  assert.deepEqual((await Promise.all([post(save), post(save)])).map(r => r.status).sort(), [204,409]);
  assert.equal((await post(approve(1))).status, 409);
  assert.deepEqual((await Promise.all([post(approve(2)), post(approve(2))])).map(r => r.status), [204,204]);
  const saved = (await (await get()).json()).revisions;
  assert.deepEqual(saved[0], original);
  assert.equal(saved[1].body, save.body);
  assert.ok(Date.parse(saved[1].approvedAt));
  assert.equal(saved.length, 2);
  const md = await download(2);
  assert.equal(md.status, 200);
  assert.match(md.headers.get("Content-Type"), /^text\/markdown; charset=utf-8$/i);
  assert.equal(md.headers.get("Content-Disposition"), `attachment; filename="report-${day}-${id}-v1-r2.md"`);
  assert.equal(md.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(Buffer.from(await md.arrayBuffer()), Buffer.from(save.body));

  async function denied(p, h, status) {
    for (const res of await Promise.all([get(p,h), post(save,p,h), post(approve(2),p,h), download(2,p,h)])) {
      assert.equal(res.status, status);
      assert.doesNotMatch(await res.text(), /日報の作業|修正済み/);
    }
  }
  await denied(other + "/" + day + "/" + id, b, 404);
  await denied(path, b, 409);
  await denied(target + "/" + month + "/" + id, a, 404);
  await denied(path, { ...a, Cookie: "" }, 401);
  reports.months = () => [];
  await denied(path, a, 403);
  reports.months = grants;
  upstream.clients[0].is_archived = true;
  await denied(path, a, 404);
  upstream.clients[0].is_archived = false;
  const member = upstream.member;
  upstream.member = secondClient;
  await denied(path, a, 409);
  upstream.member = member;
  upstream.fail = true;
  await denied(path, a, 503);
  upstream.fail = false;
  assert.equal((await download(2)).status, 200);
  const next = { ...save, revision: 2, body: "再確認が必要" };
  assert.equal((await post(next)).status, 409);
  assert.equal((await post({ ...next, approved: true })).status, 204);
  assert.equal((await download(2)).status, 409);
  assert.equal((await download(3)).status, 409);
  assert.deepEqual((await (await get()).json()).revisions.slice(0, 2), saved);
  assert.equal((await post(approve(3))).status, 204);
  const newId = await generate();
  const newPath = base + "/" + newId;
  assert.equal((await (await get()).json()).current, false);
  assert.equal((await download(3)).status, 409);
  assert.equal((await post(approve(3))).status, 409);
  assert.equal((await download(1,newPath)).status, 409);
  assert.equal((await post(approve(1),newPath)).status, 204);
  assert.equal(await (await download(1,newPath)).text(), original.body);
  assert.equal((await toggle(clientId, false, 1, a)).status, 204);
  await denied(path, a, 403);
  assert.equal((await toggle(clientId, true, 2, a)).status, 204);
  await denied(path, a, 409);
  assert.equal((await get(path, { ...a, "Extension-Setting-Version": "3" })).status, 200);
  assert.equal((await select(otherOrganization)).status, 200);
  await denied(path, a, 409);
});
