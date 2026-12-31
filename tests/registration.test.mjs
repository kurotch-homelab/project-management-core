import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { serveOwner } from "./owner-server.mjs";
import { registrationFixture } from "../packages/core-server/registration/fixture.mjs";

test("keyboard confirmation, a second tab and restored pending state", { timeout: 90_000 }, async t => {
  const f = await registrationFixture(t);
  const clock = new URL("./owner-summary-clock.mjs", import.meta.url);
  const { restart } = await serveOwner(t, f.processFixture(), { database: f.database, nodeArgs: ["--import", clock.href],
    entry: "packages/core-server/registration/test-server.mjs" });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: "ja-JP", ignoreHTTPSErrors: true, serviceWorkers: "block",
    viewport: { width: Number(process.env.OWNER_WIDTH ?? 375), height: 800 }, colorScheme: process.env.OWNER_SCHEME ?? "dark" });
  t.after(() => context.close());
  context.setDefaultTimeout(12_000);
  context.setDefaultNavigationTimeout(30_000);
  await context.route("**/*", route => [f.origin, f.issuer].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  const first = await context.newPage();
  async function login() {
    await first.goto(f.origin + "/?view=settings", { waitUntil: "domcontentloaded" });
    await first.getByRole("button", { name: "ログイン", exact: true }).press("Enter");
    await first.getByRole("button", { name: "ログアウト", exact: true }).waitFor();
  }
  await login();
  const second = await context.newPage();
  async function open(page, time) {
    await page.goto(f.origin, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /^今日の未登録 / }).press("Enter");
    await page.getByRole("button", { name: new RegExp(time + "の候補") }).press("Enter");
    const detail = page.getByRole("dialog", { name: "未登録候補の詳細" });
    const pick = detail.getByRole("combobox", { name: "取引先・案件" });
    await pick.waitFor();
    assert.equal(await detail.getByRole("button", { name: "内容を確認して登録" }).isEnabled(), false);
    await pick.press("ArrowDown");
    assert.equal(await pick.locator("option:checked").innerText(), "架空A社 · Example project A");
    await detail.getByText(f.scope.memberId).waitFor();
    await detail.getByText(/2025-12-24 から/).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    return detail.getByRole("button", { name: "内容を確認して登録" });
  }
  await open(first, "18:00:01");
  await first.keyboard.press("Escape");
  assert.deepEqual(await f.rows(), []);
  const stale = await open(first, "18:00:01");
  const fresh = await open(second, "18:00:01");
  await fresh.press("Enter");
  await second.getByText("再取得した登録済み時間を確認しました。").waitFor();
  await stale.press("Enter");
  await first.getByText(/候補または所属が更新されました/).waitFor();
  assert.equal(f.calls.length, 1);
  // A definite refusal creates nothing, so the same choice can be confirmed again.
  f.fixture.mode = "refused";
  const pending = await open(first, "18:00:05");
  const confirm = () => first.waitForResponse(res => res.url() === f.origin + f.root + "/confirm" && res.request().method() === "POST");
  const refusal = confirm();
  await pending.press("Enter");
  await first.keyboard.press("Enter");
  assert.equal((await refusal).status(), 409);
  await first.getByText(/登録先が受け付けませんでした/).waitFor();
  assert.equal(f.calls.length, 2);
  assert.deepEqual((await f.rows()).map(r => r.state), ["confirmed"]);
  f.fixture.mode = "lost";
  const receipt = confirm();
  await pending.press("Enter");
  await first.keyboard.press("Enter");
  assert.equal((await receipt).status(), 202);
  await first.goto(f.origin);
  await first.getByRole("heading", { name: "結果を確認できていない時間登録" }).waitFor();
  assert.equal(f.calls.length, 3);
  await restart();
  await login();
  await first.goto(f.origin);
  await first.getByText(/架空A社 · Example project A（保留・再送停止）/).waitFor();
  await first.getByRole("button", { name: /^今日の未登録 / }).press("Enter");
  await first.getByRole("button", { name: /18:00:05の候補/ }).press("Enter");
  await first.getByText("結果は保留です。再送を停止しました。").waitFor();
  assert.equal(await first.getByRole("button", { name: "内容を確認して登録" }).count(), 0);
  assert.equal(f.calls.length, 3);
  assert.deepEqual((await f.rows()).map(r => r.state), ["confirmed","pending"]);
});
