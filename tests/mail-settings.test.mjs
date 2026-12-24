import assert from "node:assert/strict";
import test from "node:test";
import { projectFixture } from "./owner-project-fixture.mjs";
import { mailDatabase } from "../packages/core-server/test/databases.mjs";

const endpoint = "/v1/settings/mail";
for (const width of [375, 1280]) for (const scheme of ["light", "dark"]) {
  test(`owner mail settings persist through keyboard edits and login at ${width}px in ${scheme}`, async t => {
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
