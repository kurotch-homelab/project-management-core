import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Pool } from "pg";
import { clientId, projectId, organization as a, otherOrganization as b } from "../packages/core-server/test/owner-fixture.ts";
import { foreground, revalidate, holdResponse } from "./foreground.mjs";
import { projectFixture } from "./owner-project-fixture.mjs";

const contracts = "/v1/monthly-contracts";
const projects = "/v1/projects";
const month = "2025-12";

async function readMonth(session, targetMonth = month) {
  const response = await session.get(contracts + "?month=" + targetMonth);
  assert.equal(response.status(), 200);
  const { clients } = await response.json();
  const scope = response.headers()["contract-edit-scope"];
  assert.match(scope, /^[0-9a-f]{64}$/);
  return { contract: clients[0].contract, headers: { "Contract-Edit-Scope": scope } };
}

const save = (session, read, maximumSeconds) => session.put(contracts, { ...read.contract, maximumSeconds }, read.headers);

// Wait for the real write to reach the DB, then change its context before allowing SQL to finish.
async function duringWrite(pool, table, write, change) {
  const blocker = await pool.connect();
  let pending;
  try {
    await blocker.query("BEGIN");
    assert.ok(["monthly_contracts", "project_history"].includes(table));
    await blocker.query("LOCK TABLE public." + table + " IN SHARE MODE");
    pending = write();
    const deadline = Date.now() + 8000;
    for (;;) {
      const locks = await pool.query("SELECT 1 FROM pg_locks WHERE relation=$1::regclass AND NOT granted", ["public." + table]);
      if (locks.rowCount) break;
      assert.ok(Date.now() < deadline, "expected the writer to wait for its table lock");
      await delay(20);
    }
    await change();
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
  return pending;
}

test("monthly and project edits commit only to the owner scope in which editing began", async t => {
  const { session, database, origin, upstream } = await projectFixture(t);
  const pool = new Pool({ connectionString: database.href });
  t.after(() => pool.end());
  const owner = await session(1280), peer = await session(375);
  for (const [org, limit] of [[a, 3000], [b, 9000]]) {
    await peer.select(org);
    const initial = await readMonth(owner);
    assert.equal(initial.contract.version, 0);
    if (org === a) {
      await peer.select(b);
      assert.equal((await save(owner, initial, 999)).status(), 409);
      assert.equal((await readMonth(owner)).contract.version, 0);
      await peer.select(a);
    }
    const read = await readMonth(owner);
    assert.equal((await owner.put(contracts, { ...read.contract, maximumSeconds: limit })).status(), 409);
    const beforeWrite = upstream.reads.length;
    assert.equal((await save(owner, read, limit)).status(), 200);
    assert.ok(!upstream.reads.slice(beforeWrite).some(path => path.endsWith("/time-entries")));
    assert.equal((await save(owner, read, limit + 1)).status(), 409);
  }
  for (const [source, target] of [[a, b], [b, a]]) {
    await peer.select(source);
    const draft = await readMonth(owner);
    await peer.select(target);
    assert.equal((await save(owner, draft, 3100)).status(), 409);
    const current = await readMonth(owner);
    assert.equal(current.contract.maximumSeconds, target === a ? 3000 : 9000);
    assert.equal(current.contract.version, 1);
  }

  await peer.select(a);
  const read = await readMonth(owner);
  const otherMonth = await readMonth(owner, "2026-01");
  assert.equal((await save(owner, { ...read, headers: otherMonth.headers }, 3200)).status(), 409);
  assert.equal((await save(peer, read, 3200)).status(), 409);
  assert.equal((await duringWrite(pool, "monthly_contracts", () => save(owner, read, 3100), () => peer.select(b))).status(), 409);
  await peer.select(a);
  const directory = await (await owner.get(projects)).json();
  const change = { scope: directory.scope, version: 0, clientId, projectId, from: "2025-12-01" };
  assert.equal((await duringWrite(pool, "project_history", () => owner.put(projects, change), () => peer.select(b))).status(), 409);
  assert.equal((await owner.put(projects, change)).status(), 409);
  assert.equal((await (await owner.get(projects)).json()).projects[0].version, 0);

  await peer.select(a);
  const beforeLogout = await readMonth(owner);
  assert.equal((await duringWrite(pool, "monthly_contracts", () => save(owner, beforeLogout, 3100), async () => {
    assert.equal((await owner.context.request.post(origin + "/auth/logout", { headers: { Origin: origin } })).status(), 204);
  })).status(), 401);
  assert.equal((await owner.get(contracts + "?month=" + month)).status(), 401);
  const rows = await pool.query("SELECT organization_id, maximum_seconds, version FROM monthly_contracts WHERE connection_id=$1 AND client_id=$2 AND month=$3 ORDER BY organization_id",
    [directory.scope.connectionId, clientId, month]);
  assert.deepEqual(rows.rows.map(r => [r.organization_id, Number(r.maximum_seconds), Number(r.version)]), [[a, 3000, 1], [b, 9000, 1]]);
  assert.equal((await pool.query("SELECT 1 FROM project_history WHERE connection_id=$1", [directory.scope.connectionId])).rowCount, 0);
  const sameScope = await readMonth(peer);
  assert.equal((await save(peer, sameScope, 3300)).status(), 200);
  assert.equal((await readMonth(peer)).contract.version, 2);
});

test("project status distinguishes the connection selection from its catalog and store", async t => {
  const { session, upstream, restart } = await projectFixture(t);
  let owner = await session(375);
  async function status(code) {
    const response = await owner.get(projects);
    assert.equal(response.status(), 503);
    assert.deepEqual(await response.json(), { code });
  }
  const before = upstream.reads.length;
  await status("unconnected");
  assert.equal(upstream.reads.length, before);
  await owner.select(a);
  const afterSelect = upstream.reads.length;
  upstream.fail = true;
  await status("unavailable");
  upstream.fail = false;
  assert.equal((await owner.get(projects)).status(), 200);
  assert.ok(!upstream.reads.slice(afterSelect).some(p => p.endsWith("/time-entries")));
  restart(true, "fixture_missing_store");
  owner = await session(375);
  await status("unavailable");
  restart(false);
  owner = await session(375);
  const beforeMissingStore = upstream.reads.length;
  await status("unavailable");
  assert.equal(upstream.reads.length, beforeMissingStore);
  await owner.select(null);
  await status("unconnected");
});

test("foreground checks protect the open project list and preserve same-scope keyboard drafts", async t => {
  const { session, origin, upstream } = await projectFixture(t);
  for (const width of [375, 1280]) {
    await t.test(width + "px two tabs and history", async () => {
      const owner = await session(width);
      await owner.select(a);
      const page = await owner.context.newPage();
      await page.goto(origin + "/?view=projects");
      const url = origin + projects;
      const edit = page.getByRole("button", { name: /Example project A.*所属を編集/ });
      await edit.press("Enter");
      const date = page.getByLabel("適用日（Asia/Tokyo）");
      await date.fill("2026-02-05");
      await date.focus();
      assert.equal(await revalidate(page, "focus", url), 200);
      assert.equal(await date.inputValue(), "2026-02-05");
      assert.ok(await date.evaluate(el => el === document.activeElement));
      upstream.fail = true;
      assert.equal(await revalidate(page, "focus", url), 503);
      await page.getByRole("dialog").getByText("案件の所属履歴を取得できません。").waitFor();
      assert.equal(await date.isVisible(), false);
      upstream.fail = false;
      await page.getByRole("dialog").getByRole("button", { name: "再試行" }).press("Enter");
      await date.waitFor();
      assert.equal(await date.inputValue(), "2026-02-05");
      assert.ok(await date.evaluate(el => el === document.activeElement));
      const writes = [];
      page.on("request", r => { if (r.method() === "PUT") writes.push(r.postDataJSON()); });
      const held = await holdResponse(page, url, "GET");
      await foreground(page, "focus");
      assert.equal(await held.captured, 200);
      assert.equal(await page.getByText("Example project A（" + projectId + "）", { exact: true }).first().isVisible(), false);
      await owner.settings.bringToFront();
      const settingsUrl = origin + "/v1/settings";
      assert.equal(await revalidate(owner.settings, "focus", settingsUrl), 200);
      assert.equal(await owner.settings.getByRole("combobox").inputValue(), a);
      await owner.settings.getByRole("combobox").selectOption(b);
      const [switched] = await Promise.all([
        owner.settings.waitForResponse(r => r.url() === settingsUrl && r.request().method() === "PUT"),
        owner.settings.getByRole("button", { name: "保存" }).press("Enter"),
      ]);
      assert.equal(switched.status(), 200);
      assert.equal((await (await owner.get("/v1/settings")).json()).organizationId, b);
      await page.bringToFront();
      assert.equal(await revalidate(page, "visibilitychange", url), 200);
      await page.getByRole("heading", { name: /Example project B/ }).waitFor();
      await held.release();
      assert.equal(await edit.count(), 0);
      assert.equal(await date.count(), 0);
      assert.equal(await page.getByRole("dialog").count(), 0);
      assert.deepEqual(writes, []);

      // A response from an already committed B write may arrive after switching to A.
      await page.getByRole("button", { name: /Example project B.*所属を編集/ }).press("Enter");
      await date.fill(width === 375 ? "2027-02-05" : "2026-01-02");
      await page.getByLabel("変更後のクライアント").selectOption(clientId);
      await page.getByRole("button", { name: "変更を確認" }).press("Enter");
      const saved = await holdResponse(page, url, "PUT");
      await page.getByRole("button", { name: "確定して保存" }).press("Enter");
      assert.equal(await saved.captured, 204);
      await owner.select(a);
      assert.equal(await revalidate(page, "pageshow", url), 200);
      await page.getByRole("heading", { name: /Example project A/ }).waitFor();
      await saved.release();
      assert.equal(await page.getByText("所属変更を保存しました。").count(), 0);
      assert.deepEqual(writes.map(change => change.scope.organizationId), [b]);

      await owner.select(null);
      assert.equal(await revalidate(page, "focus", url), 503);
      await page.getByText("案件の読み取り元が未接続です。").waitFor();
      await owner.select(b);
      upstream.fail = true;
      assert.equal(await revalidate(page, "focus", url), 503);
      await page.getByText("案件の所属履歴を取得できません。").waitFor();
      upstream.fail = false;
      await page.getByRole("button", { name: "再読み込み" }).press("Enter");
      await page.getByRole("heading", { name: /Example project B/ }).waitFor();
      const old = await holdResponse(page, url, "GET");
      await foreground(page, "pageshow");
      assert.equal(await old.captured, 200);
      await owner.settings.getByRole("button", { name: "ログアウト" }).press("Enter");
      await owner.settings.getByRole("button", { name: "ログイン", exact: true }).waitFor();
      assert.equal(await revalidate(page, "pageshow", url), 401);
      await old.release();
      await page.getByText("案件を表示するには接続設定でログインしてください。").waitFor();
      assert.equal(await page.getByRole("heading", { name: /Example project/ }).count(), 0);
      await page.goto(origin);
      await page.goBack();
      await page.getByText("案件を表示するには接続設定でログインしてください。").waitFor();
      assert.deepEqual(writes.map(change => change.scope.organizationId), [b]);
      await owner.context.close();
    });
  }
});
