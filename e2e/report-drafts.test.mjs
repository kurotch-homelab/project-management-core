import "./report-review.mjs";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { assertChosen, chooseOption, headingFocused, openPage } from "../tests/controls.mjs";
import { projectFixture } from "../tests/owner-project-fixture.mjs";
import { clientId, organization } from "../packages/core-server/test/owner-fixture.ts";
import { month, secondClient } from "../packages/core-server/test/extension-fixture.mjs";
import { day, reportFixture, target, withDeadline } from "../packages/core-server/test/report-fixture.mjs";

// Both synthetic companies share one name. The list keeps the catalog order.
async function selectCompany(page, index) {
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === "/v1/extensions" && r.request().method() === "GET"),
    page.getByLabel("対象クライアント").press("Enter").then(() => page.getByRole("option").nth(index).click()),
  ]);
  assert.equal(response.status(), 200);
}

async function openDrafts(page) {
  await page.getByRole("link", { name: "報告書の下書きを開く" }).press("Enter");
  await headingFocused(page, "報告書の下書き");
}

async function committedDailyJob(pool, id) {
  let job;
  for (let n = 0; n < 200 && job?.state !== "completed"; n++) {
    ({ rows: [job] } = await pool.query("SELECT state,client_id,period FROM report_jobs WHERE id=$1", [id]));
    if (job.state !== "completed") await delay(50);
  }
  assert.deepEqual(job, { state: "completed", client_id: clientId, period: day });
}

test("the server saves an original after the requesting browser closes", { timeout: 60_000 }, async t => {
  const { pool, url, config, reports, history, clients, inputs } = await reportFixture(t);
  const fixture = await projectFixture(t, config, url);
  clients(fixture.upstream);
  const owner = await fixture.session(375, "dark");
  await owner.select(organization);
  await history((await (await owner.get("/v1/projects")).json()).scope);
  const page = owner.settings;
  await openPage(page, "クライアント別の拡張機能");
  await selectCompany(page, 0);
  await page.getByRole("switch", { name: "作業報告", exact: true }).press("Space");
  await openDrafts(page);
  await chooseOption(page.getByLabel("報告の種類"), "日報");
  await page.getByRole("textbox", { name: "報告の対象日" }).fill(day);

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

  // The server finishes on its own. Wait for its commit before reading the original.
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
  await openPage(again, "報告書の下書き");
  await selectCompany(again, 0);
  await chooseOption(again.getByLabel("報告の種類"), "日報");
  await again.getByRole("textbox", { name: "報告の対象日" }).fill(day);
  // A saved version is one compact row until the owner opens it.
  await again.getByRole("button", { name: "原本 1 を確認・編集", exact: true }).waitFor();
  assert.equal(await again.getByText(row.body, { exact: true }).count(), 0);
  await again.getByText(/版 1（採用 1 件、除外 16 件）/).waitFor();
  await again.getByRole("button", { name: "原本 1 を確認・編集", exact: true }).press("Enter");
  assert.equal(await again.getByLabel("報告書本文（1 版）").inputValue(), row.body);
  assert.ok(await again.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test("a lost report receipt keeps the same daily request after a reload", { timeout: 90_000 }, async t => {
  const { pool, url, config, history, clients, inputs, reports } = await reportFixture(t);
  const fixture = await projectFixture(t, config, url);
  clients(fixture.upstream);
  const owner = await fixture.session(1280);
  await owner.select(organization);
  await history((await (await owner.get("/v1/projects")).json()).scope);
  const page = owner.settings;
  const button = name => page.getByRole("button", { name, exact: true, disabled: false });
  const kind = page.getByLabel("報告の種類");
  const date = page.getByRole("textbox", { name: "報告の対象日" });
  const toggle = page.getByRole("switch", { name: "作業報告", exact: true });
  const daily = async () => { await chooseOption(kind, "日報"); await date.fill(day); };
  await openPage(page, "クライアント別の拡張機能");
  await selectCompany(page, 1);
  await toggle.press("Space");
  await page.getByText("設定を保存しました。").waitFor();
  await selectCompany(page, 0);
  await toggle.press("Space");
  await openDrafts(page);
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
    await assertChosen(kind, "日報");
    assert.equal(await date.inputValue(), day);
  }
  await button("再読み込み").press("Enter");
  await recovered();
  await page.reload();
  await recovered();
  await chooseOption(kind, "月報");
  await button("下書きを作成").waitFor();
  await daily();
  await recovered();
  await selectCompany(page, 1);
  await assertChosen(kind, "月報");
  await daily();
  await button("下書きを作成").waitFor();
  assert.equal(await page.getByRole("button", { name: /^原本/ }).count(), 0);
  await selectCompany(page, 0);
  await recovered();
  assert.deepEqual(sent, [first]);

  async function originals() {
    const { rows } = await pool.query(`SELECT j.id, j.client_id, j.period, j.state, o.version, o.body
      FROM report_jobs j LEFT JOIN report_originals o ON o.job_id=j.id ORDER BY o.version NULLS LAST`);
    return rows;
  }
  const expected = (id, version) => ({ id, client_id: clientId, period: day, state: "completed", version, body: "日報の作業" });
  await button("原本 1 を確認・編集").press("Enter");
  assert.equal(await page.getByLabel("報告書本文（1 版）").inputValue(), "日報の作業");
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
  // The version that was asked for opens once it is ready. The earlier one stays a closed row.
  await button("下書きの履歴を更新").press("Enter");
  const row = version => page.getByRole("listitem").filter({ hasText: `版 ${version}（採用` });
  await row(2).getByRole("region", { name: "報告書の確認" }).waitFor();
  assert.equal(await row(2).getByLabel("報告書本文（1 版）").inputValue(), "日報の作業");
  await row(1).getByRole("button", { name: "原本 1 を確認・編集" }).waitFor();
  assert.equal(await page.getByRole("region", { name: "報告書の確認" }).count(), 1);

  // Leave an unconfirmed UUID that never reached the server. A later setting version cannot reuse it.
  await page.route(endpoint, route => route.request().method() === "POST" ? route.abort("failed") : route.fallback());
  await button("新しい版を作成").press("Enter");
  await page.getByText(/受付を確認できません/).waitFor();
  const settings = "/v1/extensions/" + clientId + "/report-example";
  const stamp = (await owner.get("/v1/extensions?clientId=" + clientId)).headers()["extension-view-scope"];
  const change = async (enabled, version) =>
    assert.equal((await owner.put(settings, { enabled, version }, { "Extension-View-Scope": stamp })).status(), 204);
  await change(false, 1);
  await button("再読み込み").press("Enter");
  await page.getByText(/では「作業報告」が無効です。/).waitFor();
  assert.equal(await kind.count(), 0);
  await change(true, 2);
  await button("再読み込み").press("Enter");
  await assertChosen(kind, "月報");
  await daily();
  await button("新しい版を作成").press("Enter");
  await page.getByText(/受付を確認できません/).waitFor();
  assert.notEqual(sent[3].id, sent[4].id);

  // Reauthenticate in this tab's existing history entry. The chosen owner session is part of its scope.
  const logout = await owner.context.request.post(fixture.origin + "/auth/logout", { headers: { Origin: fixture.origin } });
  assert.equal(logout.status(), 204);
  await button("再読み込み").press("Enter");
  await page.getByText(/本人確認のためログインしてください/).waitFor();
  const signedIn = await fixture.session(1280);
  await owner.context.addCookies(await signedIn.context.cookies());
  await button("再読み込み").press("Enter");
  await selectCompany(page, 0);
  await assertChosen(kind, "月報");
  await daily();
  await button("新しい版を作成").waitFor();
  assert.equal(sent.length, 5);
  assert.deepEqual(await originals(), [expected(first.id, 1), expected(next.id, 2)]);
});

test("report drafts have a page of their own", { timeout: 90_000 }, async t => {
  const { url, config, reports, history } = await reportFixture(t);
  const fixture = await projectFixture(t, config, url);
  fixture.upstream.clients[0].name = "A社";
  fixture.upstream.clients.push({ ...fixture.upstream.clients[0], id: secondClient, name: "B社" });
  const owner = await fixture.session(375, "light");
  t.after(() => owner.context.close());
  await owner.select(organization);
  await history((await (await owner.get("/v1/projects")).json()).scope);
  const page = owner.settings;
  const button = name => page.getByRole("button", { name, exact: true, disabled: false });
  const confirmation = page.getByRole("dialog", { name: "保存していない変更があります" });
  const directory = await (await owner.get("/v1/extensions")).json();
  assert.deepEqual(directory.extensions.map(item => [item.id, item.enabled, item.reports, item.reportMonths]),
    [["monthly-example", false, undefined, undefined], ["report-example", false, true, undefined]]);

  // While it is off, the page says where to turn it on. The settings lead back for the same client.
  await page.goto(fixture.origin + "/?view=report-drafts&client=" + secondClient);
  await page.getByText("B社では「作業報告」が無効です。").waitFor();
  assert.equal(await page.getByLabel("報告の種類").count(), 0);
  await page.getByRole("link", { name: "拡張機能の設定を開く" }).press("Enter");
  await headingFocused(page, "クライアント別の拡張機能");
  await assertChosen(page.getByLabel("対象クライアント"), "B社");
  assert.equal(await page.getByRole("link", { name: "報告書の下書きを開く" }).count(), 0);
  await page.getByRole("switch", { name: "作業報告", exact: true }).press("Space");
  await openDrafts(page);
  await assertChosen(page.getByLabel("対象クライアント"), "B社");
  await selectCompany(page, 0);
  await page.getByText("A社では「作業報告」が無効です。").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("client"), clientId);
  await selectCompany(page, 1);

  // The new version is named after the client and guarded like any other input.
  await button("下書きを作成").press("Enter");
  const editor = page.getByRole("region", { name: "報告書の確認" });
  for (let i = 0; i < 50 && !await editor.isVisible(); i++) {
    await button("下書きの履歴を更新").press("Enter");
    await button("下書きの履歴を更新").waitFor();
    await page.waitForTimeout(100);
  }
  assert.equal(await editor.getByRole("heading").innerText(), "B社　" + month + "　原本 1");
  assert.ok(!(await page.getByRole("main").innerText()).includes(secondClient));
  const body = page.getByLabel("報告書本文（1 版）");
  await body.fill("未保存の修正");
  await openPage(page, "接続");
  await confirmation.getByRole("button", { name: "編集を続ける" }).press("Enter");
  assert.equal(await body.inputValue(), "未保存の修正");
  await openPage(page, "接続");
  await confirmation.getByRole("button", { name: "破棄して移動" }).press("Enter");
  await headingFocused(page, "接続");

  // An entry of the former place in the settings remembers its draft and opens on this page.
  await page.evaluate(client => {
    history.replaceState({ extensionClient: client, reportDrafts: { former: "2025-12" } }, "", "/?view=extensions");
    location.reload();
  }, secondClient);
  await page.getByRole("heading", { level: 1, name: "報告書の下書き" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("view"), "report-drafts");
  await assertChosen(page.getByLabel("対象クライアント"), "B社");
  await button("原本 1 を確認・編集").waitFor();
  assert.equal(await page.evaluate(() => history.state.reportDrafts.former), "2025-12");
  const months = reports.months;
  reports.months = () => { throw new Error("synthetic grant failure detail"); };
  await button("再読み込み").press("Enter");
  await page.getByText("報告書の利用許可を確認できません。", { exact: false }).waitFor();
  reports.months = months;
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  // The menu does not depend on the extensions. Without one that offers reports the page explains what is missing.
  delete config.installed.find(item => item.reports).reports;
  await page.goto(fixture.origin + "/?view=report-drafts");
  await page.getByText("報告書に対応した拡張機能が導入されていません。").waitFor();
  const toggle = page.getByRole("button", { name: "メニューを開く", exact: true });
  await toggle.press("Enter");
  const menu = page.getByRole("navigation", { name: "メニュー" });
  await menu.getByRole("link", { name: "クライアント別の拡張機能" }).waitFor();
  assert.equal(await menu.getByRole("link", { name: "報告書の下書き" }).count(), 1);
});

test("unsaved report text is given up only after a question", { timeout: 90_000 }, async t => {
  const { url, config, reports, history } = await reportFixture(t);
  const fixture = await projectFixture(t, config, url);
  reports.months = () => ["2025-11", month];
  fixture.upstream.clients[0].name = "A社";
  fixture.upstream.clients.push({ ...fixture.upstream.clients[0], id: secondClient, name: "B社" });
  const owner = await fixture.session(1280, "light");
  t.after(() => owner.context.close());
  await owner.select(organization);
  await history((await (await owner.get("/v1/projects")).json()).scope);
  const view = await owner.get("/v1/extensions?clientId=" + clientId);
  const stamp = { "Extension-View-Scope": view.headers()["extension-view-scope"] };
  assert.equal((await owner.put("/v1/extensions/" + clientId + "/report-example", { enabled: true, version: 0 }, stamp)).status(), 204);
  const page = owner.settings;
  const button = name => page.getByRole("button", { name, exact: true, disabled: false });
  const question = page.getByRole("dialog", { name: "保存していない変更があります" });
  const kind = page.getByLabel("報告の種類");
  const body = page.getByLabel("報告書本文（1 版）");
  const text = "失いたくない修正";
  await page.goto(fixture.origin + "/?view=report-drafts&client=" + clientId);
  await chooseOption(kind, "日報");
  const date = page.getByRole("textbox", { name: "報告の対象日" });
  await page.getByLabel("報告の対象月").press("Enter").then(() => page.getByRole("option", { name: month }).click());
  await date.fill(day);
  for (const version of [1, 2]) {
    await button(version === 1 ? "下書きを作成" : "新しい版を作成").press("Enter");
    const saved = button(`原本 ${version} を確認・編集`).or(button("本文の確認を閉じる"));
    for (let i = 0; i < 50 && !(await page.getByText(`版 ${version}（採用`).isVisible()); i++) {
      await button("下書きの履歴を更新").press("Enter");
      await button("下書きの履歴を更新").waitFor();
      await page.waitForTimeout(100);
    }
    await saved.first().waitFor();
  }
  await body.waitFor();

  async function asks(leaving, kept = async () => assert.equal(await body.inputValue(), text)) {
    await leaving();
    await question.getByRole("button", { name: "編集を続ける" }).press("Enter");
    await question.waitFor({ state: "detached" });
    await kept();
  }
  const choose = (label, option) => () => page.getByLabel(label).press("Enter").then(() => page.getByRole("option", { name: option }).click());
  const ways = {
    "the kind": choose("報告の種類", "月報"),
    "the month": choose("報告の対象月", "2025-11"),
    "the date": () => date.fill(month + "-16"),
    "the client": choose("対象クライアント", "B社"),
    "closing the text": () => button("本文の確認を閉じる").press("Enter"),
    "another version": () => button("原本 1 を確認・編集").press("Enter"),
    "a new version": () => button("新しい版を作成").press("Enter"),
    "the menu": () => openPage(page, "接続"),
  };
  await body.fill(text);
  for (const [name, leaving] of Object.entries(ways)) await t.test(name, async () => {
    await asks(leaving);
    assert.equal((await kind.innerText()).trim(), "日報");
    assert.equal(await date.inputValue(), day);
  });

  await t.test("a check of the settings that failed", async () => {
    const settings = route => route.fulfill({ status: 503 });
    await page.route("**/v1/extensions*", settings);
    await button("再読み込み").press("Enter");
    await page.getByText("報告書の設定を取得できません。").waitFor();
    await asks(ways["the menu"], async () => assert.equal(await body.count(), 0));
    await page.unroute("**/v1/extensions*", settings);
    await button("再読み込み").press("Enter");
    await body.waitFor();
    assert.equal(await body.inputValue(), text);
  });

  await t.test("a save that failed", async () => {
    const lost = route => route.request().method() === "POST" ? route.abort("failed") : route.fallback();
    await page.route("**/v1/reports/**", lost);
    await button("修正を保存").press("Enter");
    await page.getByText(/操作結果を確認できません/).waitFor();
    for (const name of ["the menu", "closing the text", "the kind"]) await asks(ways[name], async () => assert.equal(await body.count(), 0));
    await page.unroute("**/v1/reports/**", lost);
    await button("本文と履歴を再取得").press("Enter");
    await body.waitFor();
    assert.equal(await body.inputValue(), text);
  });

  await t.test("giving it up", async () => {
    await ways["closing the text"]();
    await question.getByRole("button", { name: "破棄して移動" }).press("Enter");
    await body.waitFor({ state: "detached" });
    // Nothing is left to ask about.
    await openPage(page, "接続");
    await headingFocused(page, "接続");
  });
});
