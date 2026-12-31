import assert from "node:assert/strict";
import { once } from "node:events";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { publicApp } from "@project-management/core-server";
import { createProjectDemo, createProjectRoutes } from "@project-management/core-server/projects";

const path = "/v1/projects";
const project = (id, name, clientId) => ({ id, name, clientId, defaultBillable: true, archived: false });

// Three projects can be confirmed together and two have no usable client. Nothing is confirmed at first.
async function openBulk(t, newPage) {
  const session = createProjectDemo();
  session.asOf = "2025-12-31T15:30:00Z";
  session.entries = ["2025-09-05", "2025-10-08", "2025-12-06"].map((date, index) => ({
    id: "example-" + index, memberId: session.scope.memberId, projectId: index === 0 ? "p3" : "p1",
    kind: "work", billable: true, start: date + "T00:00:00Z", end: date + "T00:01:00Z",
  }));
  session.catalog.projects = [project("p1", "案件1", "a"), project("p2", "案件2", "b"), { ...project("p3", "案件3", "a"), archived: true },
    project("p4", "案件4", null), { ...project("p5", "案件5", "removed"), archived: true }];
  const app = publicApp().route(path, createProjectRoutes(async () => session));
  app.get("/", serveStatic({ root: "apps/web/dist", path: "index.html" }));
  app.get("/assets/*", serveStatic({ root: "apps/web/dist" }));
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  // The ordinary Web shows only the projects page to a server that says it is a projects demo.
  const page = await newPage(origin);
  await page.route(origin + "/?view=projects", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace("<head>", '<head><meta name="demo-mode" content="projects">') });
  });
  const writes = [];
  page.on("request", request => { if (request.method() === "PUT") writes.push(request.postDataJSON()); });
  const periods = async () => Object.fromEntries((await (await fetch(origin + path)).json()).projects.map(p => [p.id, p.periods]));
  const dialog = page.getByRole("dialog", { name: "取込時の取引先でまとめて確定" });
  const start = page.getByRole("button", { name: "まとめて確定", exact: true });
  const press = name => dialog.getByRole("button", { name, exact: true }).press("Enter");
  const result = async (name, text) => dialog.getByRole("row").filter({ hasText: name }).getByText(text).waitFor();
  const waiting = count => page.getByText(`所属が未確定の案件が ${count} 件あります`).waitFor();
  await page.goto(origin + "/?view=projects");
  return { session, origin, page, writes, periods, dialog, start, press, result, waiting };
}

const from = "2025-12-01";
const since = clientId => [{ from, untilExclusive: null, clientId }];

export async function checkBulkConfirmation(t, newPage) {
  const { session, page, writes, periods, dialog, start, press, result, waiting } = await openBulk(t, newPage);
  await waiting(5);
  await start.press("Enter");
  // Without a choice by the owner, nothing is sent.
  const date = dialog.getByRole("textbox", { name: /^適用日/ });
  assert.equal(await date.inputValue(), from);
  await dialog.getByText("選択した案件で未確定の請求実績が残る過去の月は 2 か月です。").waitFor();
  await dialog.getByText(/その月の初日以前を選んでください/).waitFor();
  assert.deepEqual((await dialog.getByRole("listitem").allInnerTexts()).map(text => text.replace(/\s+/g, " ")), ["案件4", "案件5 終了済み"]);
  assert.deepEqual(await dialog.getByRole("row").filter({ hasText: "終了済み" }).getByRole("rowheader").allInnerTexts().then(rows => rows.map(text => text.replace(/\s+/g, " "))),
    ["案件3 終了済み"]);
  await dialog.getByRole("button", { name: "3 件を確定" }).waitFor();
  await press("取消");
  await dialog.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.activeElement?.textContent.trim() === "まとめて確定");
  assert.deepEqual(writes, []);

  await start.press("Enter");
  await dialog.getByRole("checkbox", { name: "案件3を確定する" }).press("Space");
  await dialog.getByText("選択した案件で未確定の請求実績が残る過去の月は 1 か月です。").waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await press("2 件を確定");
  await dialog.getByText("2 件の所属を 2025-12-01 から確定しました。").waitFor();
  assert.deepEqual(writes, [["p1", "a"], ["p2", "b"]].map(([projectId, clientId]) => ({ scope: session.scope, projectId, from, clientId, version: 0 })));
  await press("一覧を再読み込み");
  await page.getByText("2 件のうち 2 件の所属を確定しました。").waitFor();
  await waiting(3);
  assert.deepEqual(await periods(), { p1: since("a"), p2: since("b"), p3: [], p4: [], p5: [] });

  // Only the projects that are still open are offered the next time.
  await start.press("Enter");
  await date.fill("2025-10-01");
  await press("1 件を確定");
  await result("案件3", "確定しました");
  await press("一覧を再読み込み");
  await waiting(2);
  assert.equal((await periods()).p3[0].from, "2025-10-01");
}

export async function checkBulkInterruptions(t, newPage) {
  const { session, origin, page, writes, periods, dialog, start, press, result, waiting } = await openBulk(t, newPage);
  await start.press("Enter");
  // Another tab confirms the project in the middle after the list was reviewed.
  assert.equal((await fetch(origin + path, { method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope: session.scope, projectId: "p2", from: "2025-11-01", clientId: "a", version: 0 }) })).status, 204);
  await press("3 件を確定");
  await dialog.getByText("3 件のうち 2 件を確定しました").waitFor();
  await result("案件1", "確定しました");
  await result("案件2", "所属が先に変更されていました");
  await result("案件3", "確定しました");
  assert.equal(writes.length, 3);
  await press("一覧を再読み込み");
  await waiting(2);
  assert.deepEqual((await periods()).p2, [{ from: "2025-11-01", untilExclusive: null, clientId: "a" }]);

  // An answer that never arrives may follow a commit. The rest stays unsent and the project is not sent again.
  session.catalog.projects.push(project("p6", "案件6", "a"), project("p7", "案件7", "a"), project("p8", "案件8", "b"));
  await page.getByRole("button", { name: "再読み込み", exact: true }).press("Enter");
  await waiting(5);
  await start.press("Enter");
  writes.length = 0;
  await page.route(origin + path, async route => {
    if (route.request().method() !== "PUT" || route.request().postDataJSON().projectId !== "p7") return route.fallback();
    await route.fetch();
    return route.abort("failed");
  });
  await press("3 件を確定");
  await result("案件6", "確定しました");
  await result("案件7", "結果を確認できません");
  await result("案件8", "送信していません");
  assert.equal(writes.length, 2);
  await page.unroute(origin + path);
  await press("一覧を再読み込み");
  await waiting(3);
  assert.deepEqual((await periods()).p7, since("a"));

  // A changed owner or organization stops the run at the first refusal.
  session.catalog.projects.push(project("p9", "案件9", "a"));
  await page.getByRole("button", { name: "再読み込み", exact: true }).press("Enter");
  await waiting(4);
  await start.press("Enter");
  writes.length = 0;
  const { scope } = session;
  const changed = { ...scope, organizationId: "another" };
  await page.route(origin + path, async route => {
    if (route.request().method() === "PUT") return route.fulfill({ status: 409, json: { code: "versionConflict" } });
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json(), scope: changed } });
  });
  await press("2 件を確定");
  await result("案件8", "所属が先に変更されていました");
  await result("案件9", "送信していません");
  assert.equal(writes.length, 1);
  assert.deepEqual((await periods()).p9, []);
}

export async function checkEarlierStart(t, newPage) {
  const { session, origin, page, writes, periods } = await openBulk(t, newPage);
  const { scope } = session;
  const confirm = (projectId, from, clientId, version) => session.store.confirm(scope, { scope, projectId, from, clientId, version });
  // p1 and p2 begin in December, p3 long ago, p4 only has an end and p5 a client that is gone. p6 has no history.
  session.catalog.projects.push(project("p6", "案件6", "a"));
  session.asOf = "2026-01-05T03:00:00Z";
  await confirm("p1", "2025-12-01", "a", 0); await confirm("p1", "2025-12-20", "b", 1);
  await confirm("p2", "2025-12-15", "b", 0);
  await confirm("p3", "2025-01-01", "a", 0);
  await confirm("p4", "2025-12-01", null, 0);
  await confirm("p5", "2025-12-01", "removed", 0);
  const entry = (id, projectId, date) => ({ id, memberId: scope.memberId, projectId, kind: "work", billable: true,
    start: date + "T00:00:00Z", end: date + "T00:01:00Z" });
  session.entries = [entry("1", "p1", "2025-09-17"), entry("2", "p1", "2025-11-03"), entry("3", "p2", "2025-12-02"),
    entry("4", "p2", "2025-12-16"), entry("5", "p6", "2025-03-01"), entry("6", "p5", "2025-02-01")];
  const dialog = page.getByRole("dialog", { name: "適用日をまとめて早める" });
  const date = dialog.getByRole("textbox", { name: /^適用日/ });
  const months = count => dialog.getByText(`選択した案件で未確定の請求実績が残る過去の月は ${count} か月です。`).waitFor();
  const press = name => dialog.getByRole("button", { name, exact: true }).press("Enter");
  const rows = async () => (await dialog.getByRole("rowheader").allInnerTexts()).map(text => text.replace(/\s+/g, " "));
  const result = (name, text) => dialog.getByRole("row").filter({ hasText: name }).getByText(text).waitFor();

  // The address used by the notices opens the action once.
  await page.route(origin + "/?view=projects&bulk=earlier", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace("<head>", '<head><meta name="demo-mode" content="projects">') });
  });
  await page.goto(origin + "/?view=projects&bulk=earlier");
  await dialog.waitFor();
  // The oldest record of a project that can move decides. Older ones of p5 and p6 do not.
  await page.waitForFunction(() => document.querySelector("[role=dialog] input[type=text]")?.value === "2025-09-01");
  assert.ok(!new URL(page.url()).searchParams.has("bulk"));
  await months(0);
  assert.deepEqual(await rows(), ["案件1", "案件2"]);
  await dialog.getByText("所属がこの日以前に始まる 1 件は変更しません。").waitFor();
  assert.deepEqual((await dialog.getByRole("listitem").allInnerTexts()).map(text => text.replace(/\s+/g, " ")), ["案件4", "案件5 終了済み"]);
  await dialog.getByRole("row").filter({ hasText: "案件2" }).getByText("2025-12-15").waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  // A later date leaves months behind and drops the projects that already began by then.
  await date.fill("2025-12-10");
  await months(1);
  assert.deepEqual(await rows(), ["案件2"]);
  await date.fill("2025-11-04");
  await months(2);
  assert.deepEqual(await rows(), ["案件1", "案件2"]);
  await dialog.getByRole("checkbox", { name: "案件1の適用日を早める" }).press("Space");
  await dialog.getByRole("button", { name: "1 件の適用日を早める" }).waitFor();
  await months(0);
  await press("取消");
  assert.deepEqual(writes, []);

  // Three projects, and another tab changes the one in the middle after the review.
  await confirm("p6", "2025-12-05", "a", 0);
  await page.getByRole("button", { name: "再読み込み", exact: true }).press("Enter");
  await page.getByRole("button", { name: "適用日をまとめて早める" }).press("Enter");
  await dialog.getByRole("button", { name: "3 件の適用日を早める" }).waitFor();
  assert.equal(await date.inputValue(), "2025-03-01");
  await date.fill("2025-09-01");
  await confirm("p2", "2025-12-18", "a", 1);
  const kept = await periods();
  await press("3 件の適用日を早める");
  await dialog.getByText("3 件のうち 2 件の適用日を早めました").waitFor();
  await result("案件1", "確定しました");
  await result("案件2", "所属が先に変更されていました");
  await result("案件6", "確定しました");
  assert.deepEqual(writes, [["p1", "a", 2], ["p2", "b", 1], ["p6", "a", 1]].map(([projectId, clientId, version]) =>
    ({ scope, projectId, from: "2025-09-01", clientId, version })));
  await press("一覧を再読み込み");
  await page.getByText("3 件のうち 2 件の適用日を早めました。").waitFor();
  const after = await periods();
  const earlier = (untilExclusive, clientId) => ({ from: "2025-09-01", untilExclusive, clientId });
  assert.deepEqual(after, { ...kept, p1: [earlier("2025-12-01", "a"), ...kept.p1], p6: [earlier("2025-12-05", "a"), ...kept.p6] });
  // The card shows the two periods of the same client as one.
  const history = page.getByRole("list", { name: "所属履歴" }).getByRole("listitem").filter({ hasText: "2025-09-01 から" });
  assert.deepEqual((await history.allInnerTexts()).map(text => text.replace(/\s+/g, " ")).sort(),
    ["2025-09-01 から 2025-12-20 の前日まで A社", "2025-09-01 から 終了日なし A社"]);
}
