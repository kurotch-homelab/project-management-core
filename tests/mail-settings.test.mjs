import assert from "node:assert/strict";
import test from "node:test";
import { projectFixture } from "./owner-project-fixture.mjs";
import { mailDatabase } from "../packages/core-server/test/databases.mjs";
import { holdResponse, settle } from "./foreground.mjs";
import { organization } from "../packages/core-server/test/owner-fixture.ts";

const endpoint = "/v1/settings/mail";
for (const width of [375, 1280]) for (const scheme of ["light", "dark"]) {
  test(`owner mail settings persist through keyboard edits and login at ${width}px in ${scheme}`, { timeout: 60_000 }, async t => {
    const { url } = await mailDatabase(t);
    const fixture = await projectFixture(t, undefined, url);
    const owner = await fixture.session(width, scheme);
    t.after(() => owner.context.close());
    const page = owner.settings;
    const open = () => page.getByRole("link", { name: "メール", exact: true }).press("Enter");
    await open();
    const weekly = page.getByRole("switch", { name: "週次サマリー", exact: true });
    const monthly = page.getByRole("switch", { name: "月次サマリー", exact: true });
    await weekly.waitFor();
    assert.equal(await page.locator("html").getAttribute("lang"), "ja");
    assert.equal(await page.evaluate(() => document.body.classList.contains("awsui-dark-mode")), scheme === "dark");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await weekly.isChecked(), false);
    assert.equal(await monthly.isChecked(), false);
    await weekly.focus();
    await page.keyboard.press("Tab");
    assert.ok(await monthly.evaluate(el => el === document.activeElement));
    for (const [control, expected] of [
      [monthly, { weekly: false, monthly: true }], [weekly, { weekly: true, monthly: true }],
      [monthly, { weekly: true, monthly: false }], [weekly, { weekly: false, monthly: false }],
      [monthly, { weekly: false, monthly: true }],
    ]) {
      const saved = page.waitForResponse(r => r.url().includes(endpoint + "/") && r.request().method() === "PUT");
      await control.press("Space");
      assert.equal((await saved).status(), 200);
      await page.reload();
      await weekly.waitFor();
      assert.deepEqual([await weekly.isChecked(), await monthly.isChecked()], [expected.weekly, expected.monthly]);
      assert.deepEqual(await (await owner.get(endpoint)).json(), expected);
    }
    await page.getByRole("link", { name: "接続設定へ戻る" }).press("Enter");
    await page.getByRole("button", { name: "ログアウト" }).press("Enter");
    await page.getByRole("button", { name: "ログイン", exact: true }).press("Enter");
    await open();
    await monthly.waitFor();
    assert.equal(await monthly.isChecked(), true);
    const tag = (await owner.get(endpoint)).headers().etag;
    assert.equal((await owner.put(endpoint + "/monthly", { enabled: false }, { "If-Match": tag })).status(), 200);
    await weekly.press("Space");
    await page.getByText("設定が変更されました。現在の設定を確認してください。").waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('[role="switch"]')].every(el => !el.checked));
    assert.deepEqual(await (await owner.get(endpoint)).json(), { weekly: false, monthly: false });
    await page.route("**/v1/settings/mail", route => route.fulfill({ status: 503 }), { times: 1 });
    await page.reload();
    await page.getByText("メール設定を取得できません。").waitFor();
    assert.equal(await weekly.count(), 0);
    await page.getByRole("button", { name: "再読み込み" }).press("Enter");
    await weekly.waitFor();
    assert.equal(await weekly.isChecked(), false);
  });
}

async function openMailAndConnection(t) {
  const { pool, url } = await mailDatabase(t);
  const fixture = await projectFixture(t, undefined, url);
  const owner = await fixture.session(375, "dark");
  t.after(() => owner.context.close());
  const tag = (await owner.get(endpoint)).headers().etag;
  assert.equal((await owner.put(endpoint + "/weekly", { enabled: true }, { "If-Match": tag })).status(), 200);
  const page = await owner.context.newPage();
  const connection = owner.settings;
  await page.goto(fixture.origin + "/?view=settings&section=mail");
  const weekly = page.getByRole("switch", { name: "週次サマリー", exact: true });
  const monthly = page.getByRole("switch", { name: "月次サマリー", exact: true });
  assert.ok(await weekly.isChecked());
  assert.equal(await monthly.isChecked(), false);
  async function saveConnection() {
    await connection.getByRole("combobox").selectOption(organization);
    await connection.getByRole("button", { name: "保存", exact: true }).press("Enter");
  }
  async function assertHidden() {
    await settle(page);
    assert.equal(await page.getByRole("switch").count(), 0, "previous mail choices must be hidden during owner verification");
  }
  return { ...fixture, owner, pool, page, connection, weekly, monthly, saveConnection, assertHidden };
}

test("mail session hides settings on notification and discards a successful GET after logout", { timeout: 60_000 }, async t => {
  const { page, connection, origin, saveConnection, assertHidden } = await openMailAndConnection(t);
  const oldRead = await holdResponse(page, origin + endpoint, "GET");
  await saveConnection();
  assert.equal(await oldRead.captured, 200);
  await assertHidden();
  await page.getByText("メール設定を読み込み中", { exact: true }).waitFor();

  await connection.getByRole("button", { name: "ログアウト" }).press("Enter");
  const guest = page.getByText("メール設定を開くには接続設定でログインしてください。");
  await guest.waitFor();
  await oldRead.release();
  assert.ok(await guest.isVisible());
  await assertHidden();
});

test("mail session ignores an old save while checking another owner and recovers from a failed read", { timeout: 60_000 }, async t => {
  const { owner, page, connection, pool, env, upstream, restart, origin, weekly, monthly, saveConnection, assertHidden } =
    await openMailAndConnection(t);
  const oldWrite = await holdResponse(page, origin + endpoint + "/monthly", "PUT");
  await monthly.press("Space");
  assert.equal(await oldWrite.captured, 200);
  const logoutRead = await holdResponse(page, origin + endpoint, "GET");
  await connection.getByRole("button", { name: "ログアウト" }).press("Enter");
  assert.equal(await logoutRead.captured, 401);
  await assertHidden();
  await logoutRead.release();
  await page.getByText("メール設定を開くには接続設定でログインしてください。").waitFor();

  env.OIDC_OWNER_SUBJECT = upstream.subject = "second-example-owner";
  restart(true);
  await connection.getByRole("button", { name: "ログイン", exact: true }).press("Enter");
  await connection.getByRole("combobox").waitFor();
  await pool.query("ALTER TABLE owner_mail_preferences RENAME TO offline_mail_preferences");
  await saveConnection();
  await page.getByText("メール設定を取得できません。").waitFor();
  await assertHidden();
  await pool.query("ALTER TABLE offline_mail_preferences RENAME TO owner_mail_preferences");

  const current = await holdResponse(page, origin + endpoint, "GET");
  await page.getByRole("button", { name: "再読み込み" }).press("Enter");
  assert.equal(await current.captured, 200);
  const requests = [];
  page.on("request", req => { if (req.url().startsWith(origin + endpoint)) requests.push(req); });
  await oldWrite.release();
  await assertHidden();
  assert.equal(requests.length, 0, "a stale save must not start a new read or write for the current owner");
  await current.release();
  await weekly.waitFor();
  assert.equal(await weekly.isChecked(), false);
  assert.equal(await monthly.isChecked(), false);
  assert.equal(await page.getByText("メール設定を保存しました。").count(), 0);

  const currentTag = (await owner.get(endpoint)).headers().etag;
  const saved = page.waitForResponse(r => r.url() === origin + endpoint + "/weekly" && r.request().method() === "PUT");
  await weekly.press("Space");
  const response = await saved;
  assert.equal(await response.request().headerValue("If-Match"), currentTag);
  assert.equal(response.status(), 200);
  assert.deepEqual(await (await owner.get(endpoint)).json(), { weekly: true, monthly: false });
});

test("mail session confirms a same-owner write that commits after the notification read", { timeout: 60_000 }, async t => {
  const { owner, page, pool, origin, weekly, monthly, saveConnection, assertHidden } = await openMailAndConnection(t);
  const initialTag = (await owner.get(endpoint)).headers().etag;
  const gate = await pool.connect();
  try {
    await gate.query("BEGIN");
    await gate.query("LOCK TABLE owner_mail_preferences IN SHARE MODE");
    const writing = page.waitForRequest(r => r.method() === "PUT" && r.url() === origin + endpoint + "/monthly");
    await monthly.press("Space");
    await writing;
    const read = page.waitForResponse(r => r.url() === origin + endpoint && r.request().method() === "GET");
    await saveConnection();
    const confirmed = await read;
    assert.equal(confirmed.status(), 200);
    assert.equal(confirmed.headers().etag, initialTag);
    await assertHidden();
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
  }
  await page.waitForFunction(() => document.querySelectorAll('[role="switch"]:checked').length === 2);
  assert.ok(await weekly.isEnabled());
  assert.ok(await monthly.isEnabled());
});
