import assert from "node:assert/strict";
import { assertChosen, chooseOption } from "./controls.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true });
const edit = page => button(page, "開発（dev）の所属を編集");
const reedit = page => button(page, "開発（dev）の下書きを再編集");
const reload = page => button(page, "再読み込み");
const from = page => page.getByLabel("適用日（Asia/Tokyo）");
const target = page => page.getByLabel("変更後のクライアント");

async function focused(control) {
  await control.waitFor();
  assert.ok(await control.evaluate(el => el === document.activeElement && !el.disabled));
}

async function prepare(page, date, client) {
  await edit(page).press("Enter");
  await from(page).fill(date);
  await chooseOption(target(page), client);
  await button(page, "変更を確認").press("Enter");
}

async function save(page, api, expected) {
  const response = page.waitForResponse(r => r.url() === api && r.request().method() === "PUT");
  await button(page, "確定して保存").press("Enter");
  assert.equal((await response).status(), expected);
}

export async function checkProjectConflict(page, origin) {
  const api = origin + "/v1/projects";
  const context = page.context();
  const directory = await (await context.request.get(api)).json();
  const scheduled = { scope: directory.scope, projectId: "dev", from: "2026-03-01", clientId: "b", version: 1 };
  assert.equal((await context.request.put(api, { data: scheduled })).status(), 204);
  const peer = await context.newPage();
  const writes = [];
  peer.on("request", request => { if (request.method() === "PUT") writes.push(request.postDataJSON()); });
  for (const tab of [page, peer]) await tab.goto(origin + "/?view=projects");

  await prepare(peer, "2026-02-05", "所属を終了");
  await prepare(page, "2026-02-28", "B社");
  await save(page, api, 204);
  // The scheduled period of the same client follows directly, so both read as one.
  await page.getByText("2026-02-28 から 終了日なし　B社").waitFor();
  await focused(edit(page));

  await save(peer, api, 409);
  await focused(reedit(peer));
  await peer.getByText("下書きの適用日　2026-02-05", { exact: false }).waitFor();
  await peer.getByText("下書きの変更先　所属を終了", { exact: false }).waitFor();
  await peer.getByText("2026-02-28 から 終了日なし　B社").waitFor();
  assert.ok(await peer.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const rejected = { ...scheduled, from: "2026-02-05", clientId: null, version: 2 };
  assert.deepEqual(writes, [rejected]);

  await reedit(peer).press("Enter");
  assert.equal(await from(peer).inputValue(), rejected.from);
  await assertChosen(target(peer), "所属を終了");
  await button(peer, "変更を確認").press("Enter");
  await peer.getByText("適用期間　2026-02-05 から 2026-02-28 の前日まで").waitFor();
  await button(peer, "取消").press("Enter");
  await focused(reedit(peer));
  assert.deepEqual(writes, [rejected]);

  await reload(peer).press("Enter");
  await reedit(peer).waitFor();
  await focused(reload(peer));
  await reedit(peer).press("Enter");
  await button(peer, "変更を確認").press("Enter");
  // The confirmed project can disappear from the next import while its write still succeeds.
  await peer.route(api, async route => {
    if (route.request().method() !== "GET") return route.continue();
    const latest = await (await route.fetch()).json();
    return route.fulfill({ json: { ...latest, projects: latest.projects.filter(p => p.id !== "dev") } });
  });
  await save(peer, api, 204);
  await button(peer, "保守の所属を編集").waitFor();
  await focused(reload(peer));
  assert.equal(await edit(peer).count(), 0);
  assert.deepEqual(writes, [rejected, { ...rejected, version: 3 }]);
  await peer.unroute(api);
  await peer.reload();
  await peer.getByText("2026-02-05 から 2026-02-28 の前日まで　所属履歴不明").waitFor();
  assert.equal(await reedit(peer).count(), 0);
}

export async function checkProjectScopeRecovery(page, origin) {
  const api = origin + "/v1/projects";
  const directory = await (await page.context().request.get(api)).json();
  let latest = directory;
  let failRead = false;
  const writes = [];
  await page.route(api, route => {
    if (route.request().method() === "PUT") {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { code: "versionConflict" } });
    }
    return failRead ? route.fulfill({ status: 503, json: { code: "unavailable" } }) :
      route.fulfill({ json: latest });
  });
  await page.goto(origin + "/?view=projects");
  await prepare(page, "2026-01-10", "B社");
  failRead = true;
  await save(page, api, 409);
  await page.getByText("案件の所属履歴を取得できません。").waitFor();
  await focused(reload(page));
  assert.equal(await reedit(page).count(), 0);

  failRead = false;
  // Both the imported default and the client name can change while the saved draft still targets its ID.
  latest = { ...directory, clients: directory.clients.map(c => c.id === "b" ? { ...c, name: "変更後B社" } : c),
    projects: directory.projects.map(p => p.id === "dev" ? { ...p, observedClientId: "a", version: p.version + 1 } : p) };
  await reload(page).press("Enter");
  await focused(reedit(page));
  await page.getByText("下書きの変更先　変更後B社", { exact: false }).waitFor();
  await reedit(page).press("Enter");
  assert.equal(await from(page).inputValue(), "2026-01-10");
  await assertChosen(target(page), "変更後B社");
  await page.keyboard.press("Escape");
  await button(page, "下書きを破棄").press("Enter");
  await focused(edit(page));
  assert.equal(writes.length, 1);

  // Even if all project and client IDs still exist, a draft belongs to its original scope only.
  const withoutProject = { ...directory, projects: directory.projects.filter(p => p.id !== "dev") };
  const otherScopes = ["connectionId", "organizationId", "userId", "memberId"].map(key =>
    ({ ...directory, scope: { ...directory.scope, [key]: "another" } }));
  for (const changed of [...otherScopes, withoutProject]) {
    await prepare(page, "2026-02-05", "所属を終了");
    latest = changed;
    await save(page, api, 409);
    await page.getByRole("button", { name: "保守の所属を編集" }).waitFor();
    await focused(reload(page));
    assert.equal(await reedit(page).count(), 0);
    latest = directory;
    await reload(page).press("Enter");
    await edit(page).waitFor();
    assert.equal(await reedit(page).count(), 0);
  }
  assert.equal(writes.length, 6);
}
