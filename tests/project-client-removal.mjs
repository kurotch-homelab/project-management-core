import assert from "node:assert/strict";
import { once } from "node:events";
import { assertChosen, chooseOption } from "./controls.mjs";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { publicApp } from "@project-management/core-server";
import { createProjectDemo, createProjectRoutes } from "@project-management/core-server/projects";

export async function checkRemovedClient(t, newPage) {
  const session = createProjectDemo();
  session.catalog.clients.push({ id: "c", name: "C社", archived: false });
  const app = publicApp().route("/v1/projects", createProjectRoutes(async () => session));
  app.get("/", serveStatic({ root: "apps/web/dist", path: "index.html" }));
  app.get("/assets/*", serveStatic({ root: "apps/web/dist" }));
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = origin + "/v1/projects";
  const page = await newPage(origin);
  const button = name => page.getByRole("button", { name, exact: true });
  const edit = button("開発（dev）の所属を編集");
  const date = page.getByLabel("適用日（Asia/Tokyo）");
  const target = page.getByLabel("変更後のクライアント");
  const read = async () => (await (await fetch(api)).json()).projects.find(p => p.id === "dev");
  const put = body => fetch(api, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  await page.goto(origin + "/?view=projects");
  await edit.press("Enter");
  await date.fill("2027-07-11");
  await chooseOption(target, "C社");
  await button("変更を確認").press("Enter");
  await page.getByText("変更後　C社", { exact: true }).waitFor();
  const change = { scope: session.scope, projectId: "dev", from: "2027-07-01", clientId: "b", version: 1 };
  assert.equal((await put(change)).status, 204);
  session.catalog.clients = session.catalog.clients.filter(client => client.id !== "c");
  const winner = await read();
  assert.equal(winner.version, 2);

  const response = page.waitForResponse(r => r.url() === api && r.request().method() === "PUT");
  await button("確定して保存").press("Enter");
  const conflict = await response;
  assert.equal(conflict.status(), 409);
  const reedit = button("開発（dev）の下書きを再編集");
  await reedit.waitFor();
  assert.ok(await reedit.evaluate(el => el === document.activeElement));
  await reedit.press("Enter");
  assert.equal(await date.inputValue(), "2027-07-11");
  await assertChosen(target, "c（一覧にありません）");
  await target.press("Enter");
  assert.equal(await page.getByRole("option", { name: "c（一覧にありません）" }).getAttribute("aria-disabled"), "true");
  await page.keyboard.press("Escape");
  assert.ok(await button("変更を確認").isDisabled());
  const invalid = await put({ ...change, from: "2027-07-11", clientId: "c", version: 2 });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { code: "invalidInput" });
  assert.deepEqual(await read(), winner);

  await chooseOption(target, "A社");
  await button("変更を確認").press("Enter");
  await page.getByText("変更後　A社", { exact: true }).waitFor();
  assert.deepEqual(await read(), winner);
  await button("確定して保存").press("Enter");
  await page.getByText("2027-07-11 から 終了日なし　A社", { exact: true }).waitFor();
  const saved = await read();
  assert.equal(saved.version, 3);
  assert.deepEqual(saved.periods.at(-1), { from: "2027-07-11", untilExclusive: null, clientId: "a" });
}
