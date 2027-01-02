import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { projectFixture } from "./owner-project-fixture.mjs";
import { chooseOption, headingFocused, logout, openPage } from "./controls.mjs";
import { mailDatabase } from "../packages/core-server/test/databases.mjs";
import { organization, otherOrganization, projectId } from "../packages/core-server/test/owner-fixture.ts";

const sha = text => createHash("sha256").update(text).digest("hex");
const site = "example.test/demo/site-a";

async function devicesFixture(t, width, scheme) {
  const { pool, url } = await mailDatabase(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2025, 11, 24, 12) });
  const fixture = await projectFixture(t, undefined, url);
  const owner = await fixture.session(width, scheme);
  t.after(() => owner.context.close());
  fixture.upstream.entries.length = 0;
  await owner.select(organization);
  const { origin } = fixture;
  const post = async (path, data, token) => {
    const response = await fetch(origin + path, { method: "POST", body: JSON.stringify(data),
      headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) } });
    return { status: response.status, body: await response.json() };
  };
  async function register(code, name, platform = "windows", credential = randomBytes(32).toString("base64url")) {
    const { status, body } = await post("/v1/device-registrations", { protocolVersion: 2, code, credentialSha256: sha(credential), name, platform });
    assert.equal(status, 201);
    return { credential, deviceId: body.deviceId, send: async events => {
      const reply = await post("/v1/device-events", { protocolVersion: 2, deviceId: body.deviceId, events: events.map(([start, end, workspace], index) =>
        ({ eventId: "interval-" + index, position: index + 1, start: `2025-12-24T${start}Z`, end: `2025-12-24T${end}Z`, workspace })) }, credential);
      assert.equal(reply.status, 200);
    }, status: (appVersion, pending) => post("/v1/device-status", { protocolVersion: 2, deviceId: body.deviceId, appVersion, pending }, credential) };
  }
  const pair = async () => (await (await owner.context.request.post(origin + "/v1/devices/pairings", { data: {}, headers: { Origin: origin } })).json()).code;
  return { ...fixture, pool, owner, page: owner.settings, register, pair };
}

const narrowEnough = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const focused = locator => locator.evaluate(el => el === document.activeElement || el.contains(document.activeElement));

for (const [width, scheme] of [[375, "dark"], [1280, "light"]]) {
  test(`the owner adds, renames, reconnects and revokes a device at ${width}px (${scheme})`, { timeout: 90_000 }, async t => {
    const { page, origin, register, pool } = await devicesFixture(t, width, scheme);
    await page.goto(origin);
    await page.getByRole("button", { name: "今日の未登録 未接続", exact: true }).press("Enter");
    await page.getByRole("dialog", { name: "今日の未登録候補" }).getByRole("link", { name: "端末を追加する画面を開く" }).press("Enter");
    await headingFocused(page, "端末");
    await page.getByText("端末はまだありません。").waitFor();
    await page.getByText("作業場所はまだありません。").waitFor();

    const add = page.getByRole("button", { name: "端末を追加", exact: true });
    const dialog = name => page.getByRole("dialog", { name, exact: true });
    const code = async box => (await box.locator("strong").filter({ hasText: /^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/ }).innerText());
    await add.press("Enter");
    const adding = dialog("端末を追加");
    await adding.getByText("アプリは配布元から入れてください。").waitFor();
    const unused = await code(adding);
    await adding.getByText(origin, { exact: true }).waitFor();
    assert.match(await adding.getByRole("timer").innerText(), /^(10分00|9分5\d)秒$/);
    for (const name of ["接続先をコピー", "登録コードをコピー"]) assert.ok(await adding.getByRole("button", { name }).isVisible());
    assert.ok(await narrowEnough(page));
    await page.keyboard.press("Escape");
    await adding.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.textContent === "端末を追加");

    // An expired code is replaced on request. Its successor is the only one that works.
    await page.clock.install();
    await add.press("Enter");
    const first = await code(adding);
    assert.notEqual(first, unused);
    await page.clock.fastForward(600_000);
    await adding.getByText("コードの期限が切れました").waitFor();
    assert.equal(await adding.getByText(first).count(), 0);
    await adding.getByRole("button", { name: "新しいコードを発行" }).press("Enter");
    const device = await register(await code(adding), "自宅のPC");
    await page.clock.runFor(6000);
    await page.getByText("自宅のPCを登録しました。").waitFor();
    await adding.waitFor({ state: "detached" });
    assert.ok(await focused(add));
    assert.deepEqual(await device.status("0.9.0", 1234), { status: 200, body: { protocolVersion: 2, receivedThrough: 0 } });
    await page.reload();
    const card = page.getByRole("listitem").filter({ has: page.getByRole("button", { name: /を再接続$/ }) });
    for (const text of ["自宅のPC", "通信中", "1,234件", "0.9.0", "Windows"]) await card.getByText(text, { exact: true }).waitFor();
    assert.ok(await narrowEnough(page));

    await card.getByRole("button", { name: "自宅のPCの名前を変更" }).press("Enter");
    const renaming = dialog("端末の名前を変更");
    const name = renaming.getByRole("textbox", { name: "名前" });
    await name.fill("あ".repeat(61));
    await renaming.getByText("60文字以内で入力してください。").waitFor();
    assert.ok(await renaming.getByRole("button", { name: "保存", exact: true }).isDisabled());
    await name.fill("机のPC");
    await name.press("Enter");
    await page.getByText("名前を「机のPC」に変えました。").waitFor();
    await card.getByText("机のPC", { exact: true }).waitFor();

    // States which need the owner are words, not only colours.
    for (const [change, text] of [["expires_at = now() + interval '9 days 1 hour'", "期限まであと10日"],
      ["last_seen_at = now() - interval '5 days'", "5日間通信がありません"], ["expires_at = now()", "期限切れ。再接続が必要です"]]) {
      await pool.query("UPDATE sync_devices SET " + change);
      await page.reload();
      await card.getByText(text).waitFor();
    }
    await card.getByRole("button", { name: "机のPCを再接続" }).press("Enter");
    const reconnecting = dialog("机のPCを再接続");
    assert.equal(await reconnecting.getByText("アプリは配布元から入れてください。").count(), 0);
    const again = await register(await code(reconnecting), "別の名前");
    assert.equal(again.deviceId, device.deviceId);
    await page.clock.runFor(6000);
    await page.getByText("机のPCを再接続しました。").waitFor();
    await card.getByText("通信中", { exact: true }).waitFor();

    const revoke = card.getByRole("button", { name: "机のPCを取り消す" });
    await revoke.press("Enter");
    const revoking = dialog("机のPCを取り消しますか");
    await revoking.getByText("受け取った記録も、未登録時間の計算から外れます。登録済みの時間は変わりません。").waitFor();
    await revoking.getByRole("button", { name: "やめる" }).press("Enter");
    await revoking.waitFor({ state: "detached" });
    assert.equal((await again.status("0.9.0", 0)).status, 200);
    await revoke.press("Enter");
    await revoking.getByRole("button", { name: "取り消す", exact: true }).press("Enter");
    await page.getByText("机のPCを取り消しました。").waitFor();
    assert.equal((await again.status("0.9.0", 0)).status, 401);
    await page.getByText("端末はまだありません。").waitFor();
    await page.getByRole("button", { name: "取り消した端末（1）" }).press("Enter");
    await page.getByText(/^机のPC　.*に取り消し$/).waitFor();
    assert.ok(await narrowEnough(page));
  });

  test(`workspaces get a project and candidates explain themselves at ${width}px (${scheme})`, { timeout: 90_000 }, async t => {
    const { page, origin, register, pair, owner } = await devicesFixture(t, width, scheme);
    const { scope } = await (await owner.get("/v1/projects")).json();
    assert.equal((await owner.put("/v1/projects", { scope, projectId, from: "2025-12-01", clientId: (await (await owner.get("/v1/projects")).json()).clients[0].id, version: 0 })).status(), 204);
    const device = await register(await pair(), "自宅のPC");
    await device.send([["01:02:00", "01:42:00", site], ["01:10:00", "01:30:00", "メモ"], ["04:00:00", "04:10:00", "個人用"], ["11:20:00", "12:00:00", site]]);

    await page.goto(origin + "/?view=candidates");
    const row = text => page.getByRole("button", { name: text });
    await row(`の候補 42分、作業中、${site} → 案件を決めていません`).waitFor();
    await row(new RegExp(`時間を分けた候補、メモ → 案件を決めていません$`)).waitFor();
    await row(/の候補 12分、個人用/).press("Enter");
    const detail = page.getByRole("dialog", { name: "未登録候補の詳細" });
    await detail.getByText("決めていません", { exact: true }).waitFor();
    await detail.getByRole("link", { name: "作業場所の案件を決める" }).press("Enter");
    await headingFocused(page, "端末");

    await page.getByText("案件を決めていない場所が3件あります。").waitFor();
    const list = page.getByRole("list", { name: "作業場所" });
    const order = await list.locator("strong").allInnerTexts();
    assert.deepEqual(order, [site, "個人用", "メモ"]);
    const project = page.getByRole("button", { name: `${site}の案件` });
    const exclude = page.getByRole("switch", { name: "個人用を仕事に数えない" });
    await chooseOption(project, "Example project A");
    await page.getByText(`${site}の設定を保存しました。`).waitFor();
    assert.ok(await focused(project));
    await exclude.press("Space");
    await page.getByText("個人用の設定を保存しました。").waitFor();
    assert.ok(await focused(exclude));
    await page.getByText("案件を決めていない場所が1件あります。").waitFor();
    assert.deepEqual(await list.locator("strong").allInnerTexts(), order);
    assert.ok(await narrowEnough(page));

    // A change made elsewhere is shown instead of being overwritten.
    const memo = { workspace: "メモ", projectId: null, excluded: true, version: 0 };
    assert.equal((await owner.put("/v1/workspaces", memo)).status(), 200);
    await chooseOption(page.getByRole("button", { name: "メモの案件" }), "Example project A");
    await page.getByText("ほかの画面で設定が変わりました。いまの設定を確認してください。").waitFor();
    await page.waitForFunction(() => document.querySelector('[role="switch"][aria-label^="メモ"], [aria-label^="メモを"]')?.checked);
    const saved = (await (await owner.get("/v1/workspaces")).json()).workspaces;
    assert.deepEqual(saved.map(w => [w.workspace, w.projectId, w.excluded, w.version]),
      [[site, projectId, false, 1], ["メモ", null, true, 1], ["個人用", null, true, 1]]);

    // Two quick changes of one row are saved in order.
    const memoSwitch = page.getByRole("switch", { name: "メモを仕事に数えない" });
    await memoSwitch.press("Space");
    await memoSwitch.press("Space");
    await memoSwitch.press("Space");
    const stored = async () => (await (await owner.get("/v1/workspaces")).json()).workspaces.find(w => w.workspace === "メモ");
    for (let tries = 0; (await stored()).version < 4 && tries < 50; tries++) await page.waitForTimeout(100);
    await page.getByText("メモの設定を保存しました。").waitFor();
    assert.deepEqual(await stored(), { ...saved[1], excluded: false, version: 4 });
    assert.equal((await owner.put("/v1/workspaces", { ...memo, version: 4 })).status(), 200);

    // The assigned project is suggested. Work still going on cannot be registered.
    await page.route("**/v1/registration", route => route.fulfill({ json: { enabled: true, scope, pending: [] } }));
    const candidate = { workspaces: [site], projectId, allocated: false };
    const option = { id: projectId, name: "Example project A", version: 1, clientId: "client", clientName: "A社", confirmation: "a".repeat(64) };
    await page.route("**/v1/registration/review?*", route => route.fulfill({ json: { scope, state: "available", candidate,
      options: [{ ...option, id: "other", name: "ほかの案件", confirmation: "b".repeat(64) }, option] } }));
    await openPage(page, "未登録時間");
    await row(`の候補 42分、作業中、${site} → Example project A`).press("Enter");
    await detail.getByText("まだ時間が増える可能性があるため、登録できません。").waitFor();
    assert.equal(await detail.getByRole("combobox").count(), 0);
    await page.keyboard.press("Escape");
    await row(/10:00:00の候補 42分、example/).press("Enter");
    await page.waitForFunction(() => document.querySelector("dialog select")?.selectedOptions[0]?.textContent === "A社 · Example project A");
    assert.ok(await detail.getByRole("button", { name: "内容を確認して登録" }).isEnabled());
    await page.keyboard.press("Escape");
    // The assignment changed after this list was read.
    candidate.projectId = null;
    await row(/10:00:00の候補 42分、example/).press("Enter");
    await detail.getByText("候補の作業場所か案件が変わりました。最新の状態を確認してください。").waitFor();
    assert.equal(await detail.getByRole("combobox").count(), 0);
    assert.ok(await detail.getByRole("button", { name: "状態を再取得" }).isVisible());
    assert.ok(await narrowEnough(page));
  });
}

for (const [width, scheme] of [[375, "dark"], [1280, "light"]]) test(`materials are deleted where they belong, without any extension, at ${width}px (${scheme})`, { timeout: 90_000 }, async t => {
  const { page, origin, register, pair, pool, owner } = await devicesFixture(t, width, scheme);
  for (const file of ["extensions/001_client_extensions.sql", "extensions/002_running_jobs.sql", "reports/001_report_drafts.sql", "reports/002_report_revisions.sql", "reports/003_report_generation.sql", "reports/004_report_finishing.sql"]) {
    await pool.query(await readFile(new URL("../packages/core-server/" + file, import.meta.url), "utf8"));
  }
  assert.deepEqual((await (await owner.get("/v1/extensions")).json()).extensions, []);
  const device = await register(await pair(), "自宅のPC");
  await device.send([["01:02:00", "01:42:00", site]]);
  // Materials are kept by the clock of the database, which is not the one of this test.
  const { rows: [{ now }] } = await pool.query("SELECT now() AS now");
  const at = days => new Date(now.getTime() - days * 86400_000).toISOString().replace(/\.\d+Z$/, "Z");
  const material = (n, workspace, days) => ({ materialId: sha("material " + n), workspace, at: at(days), kind: "request", session: sha("session"), text: "架空の依頼" + n });
  const sent = await fetch(origin + "/v1/device-materials", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + device.credential },
    body: JSON.stringify({ protocolVersion: 2, deviceId: device.deviceId, items: [material(1, site, 3), material(2, site, 1), material(3, "素材だけの場所", 2)] }) });
  assert.equal(sent.status, 200);
  const kept = async () => (await pool.query("SELECT workspace, count(text)::int AS count FROM report_materials GROUP BY workspace ORDER BY workspace")).rows;

  await page.goto(origin + "/?view=devices");
  const list = page.getByRole("list", { name: "作業場所" }), row = name => list.getByRole("listitem").filter({ hasText: name });
  const day = days => new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", dateStyle: "medium" }).format(new Date(at(days)));
  await row(site).getByText("報告書の素材 2 件", { exact: true }).waitFor();
  await row(site).getByText(`${day(3)}〜${day(1)}`, { exact: true }).waitFor();
  await row("素材だけの場所").getByText("報告書の素材 1 件", { exact: true }).waitFor();
  await page.getByText("「時間と報告書の素材」「時間だけ」「送らない」を選びます。", { exact: false }).waitFor();
  assert.ok(await narrowEnough(page));
  const shot = async name => { if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, `${name}-${width}-${scheme}.png`), fullPage: true }); };
  await shot("materials");

  const ask = page.getByRole("button", { name: site + "の素材を消す", exact: true }), question = page.getByRole("dialog", { name: "素材を消しますか" });
  await ask.press("Enter");
  await question.getByText("作成済みの下書きと作業時間の記録は残ります。", { exact: false }).waitFor();
  await shot("materials-question");
  await page.keyboard.press("Escape");
  await question.waitFor({ state: "detached" });
  assert.ok(await focused(ask));
  assert.deepEqual((await kept()).map(row => row.count), [2, 1]);

  await ask.press("Enter");
  const erase = question.getByRole("button", { name: "消す", exact: true });
  await page.route("**/v1/workspaces/delete-materials", route => route.abort("failed"), { times: 1 });
  await erase.press("Enter");
  await question.getByText("消せたか確認できません。もう一度試してください。").waitFor();
  await erase.and(page.locator(":enabled")).press("Enter");
  await page.getByText(site + "の素材 2 件を消しました。", { exact: true }).waitFor();
  await ask.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.activeElement?.textContent === "作業場所");
  assert.deepEqual(await kept(), [{ workspace: site, count: 0 }, { workspace: "素材だけの場所", count: 1 }]);
  await row(site).waitFor();

  // A place that was only known for its materials goes with them, and the answer stays.
  await page.getByRole("button", { name: "素材だけの場所の素材を消す", exact: true }).press("Enter");
  await erase.press("Enter");
  await page.getByText("素材だけの場所の素材 1 件を消しました。", { exact: true }).waitFor();
  await row("素材だけの場所").waitFor({ state: "detached" });
  assert.ok(await page.getByText("素材だけの場所の素材 1 件を消しました。", { exact: true }).isVisible());
});

test("devices disappear with the session or the organization and survive a failed reread", { timeout: 60_000 }, async t => {
  const { page, origin, register, pair, owner } = await devicesFixture(t, 1280, "light");
  await register(await pair(), "自宅のPC");
  await page.goto(origin + "/?view=devices");
  const card = page.getByText("自宅のPC", { exact: true });
  await card.waitFor();
  await page.route("**/v1/devices", route => route.fulfill({ status: 503 }), { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByText("最新の状態を取得できません。前に取得した内容を表示しています。").waitFor();
  assert.ok(await card.isVisible());
  await page.getByRole("button", { name: "再試行" }).press("Enter");
  await page.getByText("最新の状態を取得できません。").waitFor({ state: "detached" });
  // Names of projects are not needed to manage devices.
  await page.route("**/v1/projects", route => route.fulfill({ status: 503, json: { code: "unavailable" } }));
  await page.reload();
  await card.waitFor();
  await page.unroute("**/v1/projects");

  // The list notices a registration by itself, without any action on this page.
  const add = page.getByRole("button", { name: "端末を追加", exact: true });
  await add.press("Enter");
  const code = await page.getByRole("dialog", { name: "端末を追加" }).locator("strong").filter({ hasText: /^.{4}(-.{4}){4}$/ }).innerText();
  await register(code, "ノートPC", "macos");
  await page.getByText("ノートPCを登録しました。").waitFor({ timeout: 15_000 });
  await add.press("Enter");
  await page.getByRole("dialog", { name: "端末を追加" }).getByRole("timer").waitFor();
  await owner.select(otherOrganization);
  await page.evaluate(() => { const channel = new BroadcastChannel("owner-connection"); channel.postMessage("x"); channel.close(); });
  await page.getByText("端末はまだありません。").waitFor();
  assert.equal(await page.getByRole("dialog", { name: "端末を追加" }).count(), 0);
  await owner.select(null);
  await page.reload();
  await page.getByText("時間記録の組織を選んでいません").waitFor();
  await logout(page);
  await page.goto(origin + "/?view=devices");
  await page.getByText("端末を表示するには、本人確認のためログインしてください。").waitFor();
});
