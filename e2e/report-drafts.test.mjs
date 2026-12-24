import assert from "node:assert/strict";
import test from "node:test";
import { withDeadline } from "../tests/deadline.mjs";
import { projectFixture } from "../tests/owner-project-fixture.mjs";
import { clientId, organization } from "../packages/core-server/test/owner-fixture.ts";
import { secondClient } from "../packages/core-server/test/extension-fixture.mjs";
import { day, reportFixture, target } from "../packages/core-server/test/report-fixture.mjs";

async function committedDailyJob(pool, id) {
  const db = await pool.connect();
  try {
    await db.query("SET statement_timeout='10s'");
    const { rows: [job] } = await db.query("SELECT state,client_id,period FROM report_jobs WHERE id=$1 FOR UPDATE", [id]);
    assert.deepEqual(job, { state: "completed", client_id: clientId, period: day });
  } finally { db.release(true); }
}

test("the server saves an original after the requesting browser closes", { timeout: 60_000 }, async t => {
  const { pool, url, config, reports, history, clients, inputs } = await reportFixture(t);
  const fixture = await projectFixture(t, config, url);
  clients(fixture.upstream);
  const owner = await fixture.session(375, "dark");
  await owner.select(organization);
  await history((await (await owner.get("/v1/projects")).json()).scope);
  const page = owner.settings;
  await page.getByRole("link", { name: "クライアント別の拡張機能" }).press("Enter");
  await page.getByLabel("対象クライアント").selectOption(clientId);
  await page.getByRole("switch", { name: "作業報告", exact: true }).press("Space");
  await page.getByLabel("報告の種類").selectOption("day");
  await page.getByLabel("報告の対象日").fill(day);

  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.signal.addEventListener("abort", () => release.resolve(), { once: true });
  const generate = reports.generate;
  reports.generate = async input => {
    entered.resolve();
    await release.promise;
    return generate(input);
  };
  const endpoint = fixture.origin + target + "/" + day;
  const receipt = Promise.withResolvers();
  fixture.web.on("request", (req, res) => {
    if (req.method === "POST" && fixture.origin + req.url === endpoint) {
      res.once("finish", () => receipt.resolve(res.statusCode));
    }
  });
  const create = page.getByRole("button", { name: "下書きを作成", exact: true, disabled: false });
  let id;
  try {
    await create.waitFor();
    const [request] = await Promise.all([
      page.waitForRequest(r => r.url() === endpoint && r.method() === "POST"),
      create.click(),
    ]);
    id = request.postDataJSON().id;
    assert.match(id, /^[a-f0-9-]{36}$/i);
    assert.equal(await withDeadline(receipt.promise, "Server did not finish the report receipt"), 202);
    await withDeadline(entered.promise, "Generator did not receive the accepted request");
    await withDeadline(owner.context.close(), "Requesting browser context did not close");
    const { rows } = await pool.query(`SELECT j.state, count(o.job_id)::int AS originals
      FROM report_jobs j LEFT JOIN report_originals o ON o.job_id=j.id
      WHERE j.id=$1 AND j.client_id=$2 AND j.period=$3 GROUP BY j.state`, [id, clientId, day]);
    assert.deepEqual(rows, [{ state: "pending", originals: 0 }]);
  } finally { release.resolve(); }

  // The generator held the job lock. Wait for its commit before taking a fresh snapshot of the original.
  await committedDailyJob(pool, id);
  const { rows: originals } = await pool.query(
    "SELECT version,body,included,excluded FROM report_originals WHERE job_id=$1 AND client_id=$2 AND period=$3",
    [id, clientId, day]);
  assert.deepEqual(originals, [{ version: 1, body: "日報の作業", included: 1, excluded: 16 }]);
  const [row] = originals;
  assert.equal(inputs.length, 1);
  assert.deepEqual(inputs[0].materials.map(m => m.text), [row.body]);

  const later = await fixture.session(1280, "light");
  t.after(() => later.context.close());
  const again = later.settings;
  await again.getByRole("link", { name: "クライアント別の拡張機能" }).press("Enter");
  await again.getByLabel("対象クライアント").selectOption(clientId);
  await again.getByLabel("報告の種類").selectOption("day");
  await again.getByLabel("報告の対象日").fill(day);
  await again.getByText(row.body, { exact: true }).waitFor();
  await again.getByText(/版 1（採用 1 件、除外 16 件）/).waitFor();
  assert.ok(await again.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test("a lost report receipt keeps the same daily request after settings reload", { timeout: 90_000 }, async t => {
  const { pool, url, config, history, clients, inputs, reports } = await reportFixture(t);
  const fixture = await projectFixture(t, config, url);
  clients(fixture.upstream);
  const owner = await fixture.session(1280);
  await owner.select(organization);
  await history((await (await owner.get("/v1/projects")).json()).scope);
  const page = owner.settings;
  const button = name => page.getByRole("button", { name, exact: true, disabled: false });
  const kind = page.getByLabel("報告の種類");
  const date = page.getByLabel("報告の対象日");
  const client = page.getByLabel("対象クライアント");
  const toggle = page.getByRole("switch", { name: "作業報告", exact: true });
  const daily = async () => { await kind.selectOption("day"); await date.fill(day); };
  await page.getByRole("link", { name: "クライアント別の拡張機能" }).press("Enter");
  await client.selectOption(clientId);
  await toggle.press("Space");
  await daily();
  const endpoint = fixture.origin + target + "/" + day;
  const sent = [];
  page.on("request", req => {
    if (req.method() === "POST" && new URL(req.url()).pathname.startsWith("/v1/reports/")) {
      sent.push({ url: req.url(), id: req.postDataJSON().id });
    }
  });
  // Complete the POST on the real server, then drop only the response on its way to the browser.
  await button("下書きを作成").waitFor();
  const loseReceipt = async route => {
    if (route.request().method() !== "POST") return route.fallback();
    const receipt = await route.fetch();
    assert.equal(receipt.status(), 202);
    assert.deepEqual(await receipt.json(), { id: route.request().postDataJSON().id });
    await route.abort("failed");
  };
  await page.route(endpoint, loseReceipt);
  await button("下書きを作成").press("Enter");
  await page.getByText(/受付を確認できません/).waitFor();
  await page.unroute(endpoint, loseReceipt);
  assert.equal(sent.length, 1);
  const [first] = sent;
  assert.equal(first.url, endpoint);

  async function recovered() {
    await page.getByText(/前回の依頼は受付済みです/).waitFor();
    await button("同じ依頼を再試行").waitFor();
    assert.equal(await kind.inputValue(), "day");
    assert.equal(await date.inputValue(), day);
  }
  await button("再読み込み").press("Enter");
  await recovered();
  await page.reload();
  await recovered();
  await kind.selectOption("month");
  await button("下書きを作成").waitFor();
  await daily();
  await recovered();
  await client.selectOption(secondClient);
  await toggle.press("Space");
  assert.equal(await kind.inputValue(), "month");
  await daily();
  await button("下書きを作成").waitFor();
  assert.equal(await page.getByText("日報の作業", { exact: true }).count(), 0);
  await client.selectOption(clientId);
  await recovered();
  assert.deepEqual(sent, [first]);

  async function originals() {
    const { rows } = await pool.query(`SELECT j.id, j.client_id, j.period, j.state, o.version, o.body
      FROM report_jobs j LEFT JOIN report_originals o ON o.job_id=j.id ORDER BY o.version NULLS LAST`);
    return rows;
  }
  const expected = (id, version) => ({ id, client_id: clientId, period: day, state: "completed", version, body: "日報の作業" });
  await page.getByText("日報の作業", { exact: true }).waitFor();
  assert.deepEqual(await originals(), [expected(first.id, 1)]);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify([history.state, sessionStorage, localStorage])), /日報の作業|所属未確定/);
  await button("同じ依頼を再試行").press("Enter");
  await button("新しい版を作成").waitFor();
  assert.deepEqual(sent, [first, first]);
  assert.deepEqual(await originals(), [expected(first.id, 1)]);

  // A deliberate new version gets its own UUID. Observe the commit independently of a UI refresh.
  const entered = Promise.withResolvers();
  const generate = reports.generate;
  reports.generate = input => { entered.resolve(); return generate(input); };
  await button("新しい版を作成").press("Enter");
  await withDeadline(entered.promise, "A new version did not reach the generator");
  assert.equal(sent.length, 3);
  const next = sent[2];
  assert.equal(next.url, endpoint);
  assert.notEqual(next.id, first.id);
  await committedDailyJob(pool, next.id);
  assert.deepEqual(await originals(), [expected(first.id, 1), expected(next.id, 2)]);
  assert.equal(inputs.length, 2);

  // Leave an unconfirmed UUID that never reached the server. A later setting version cannot reuse it.
  await page.route(endpoint, route => route.request().method() === "POST" ? route.abort("failed") : route.fallback());
  await button("新しい版を作成").press("Enter");
  await page.getByText(/受付を確認できません/).waitFor();
  await toggle.press("Space");
  await kind.waitFor({ state: "detached" });
  await toggle.press("Space");
  assert.equal(await kind.inputValue(), "month");
  await daily();
  await button("新しい版を作成").press("Enter");
  await page.getByText(/受付を確認できません/).waitFor();
  assert.notEqual(sent[3].id, sent[4].id);

  // Reauthenticate in this tab's existing history entry. The chosen owner session is part of its scope.
  const logout = await owner.context.request.post(fixture.origin + "/auth/logout", { headers: { Origin: fixture.origin } });
  assert.equal(logout.status(), 204);
  await button("再読み込み").press("Enter");
  await page.getByText(/接続設定でログインしてください/).waitFor();
  const signedIn = await fixture.session(1280);
  await owner.context.addCookies(await signedIn.context.cookies());
  await button("再読み込み").press("Enter");
  await client.selectOption(clientId);
  assert.equal(await kind.inputValue(), "month");
  await daily();
  await button("新しい版を作成").waitFor();
  assert.equal(sent.length, 5);
  assert.deepEqual(await originals(), [expected(first.id, 1), expected(next.id, 2)]);
});
