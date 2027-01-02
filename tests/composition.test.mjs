import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { account, headingFocused, logout, openPage } from "./controls.mjs";

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

// COMPOSED_WEB names a Web build whose extensions.ts was replaced. Otherwise build one beside the ordinary build.
async function composedWeb(t) {
  if (process.env.COMPOSED_WEB) return process.env.COMPOSED_WEB;
  const { build } = await import("vite");
  const outDir = await mkdtemp(join(tmpdir(), "composed-web-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  await build({ root: "apps/web", logLevel: "error", build: { outDir, emptyOutDir: true }, plugins: [{
    name: "synthetic-composition", enforce: "pre",
    resolveId: (id, importer) => id === "./extensions" && importer?.replaceAll("\\", "/").includes("apps/web/src/")
      ? resolve("tests/composition/extensions.ts") : null,
  }] });
  return outDir;
}

async function serve(t, root) {
  const session = { active: true };
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname === "/auth/logout") { session.active = false; res.writeHead(204).end(); return; }
    if (pathname === "/api/health") { res.end("ok"); return; }
    if (pathname.startsWith("/v1/")) {
      if (!session.active) { res.writeHead(401).end(); return; }
      if (pathname !== "/v1/settings") { res.writeHead(503, { "Content-Type": "application/json" }).end('{"code":"unavailable"}'); return; }
      res.setHeader("ETag", '"synthetic"').setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ organizations: [], organizationId: null }));
      return;
    }
    const file = pathname === "/" ? "index.html" : pathname.slice(1);
    const body = await readFile(join(root, file)).catch(() => null);
    if (!body) { res.writeHead(404).end(); return; }
    res.setHeader("Content-Type", types[extname(file)] ?? "application/octet-stream").end(body);
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise(done => { server.close(done); server.closeAllConnections(); }));
  return "http://127.0.0.1:" + server.address().port;
}

test("a composition replaces extensions.ts to add pages, connections and banners", { timeout: 90_000 }, async t => {
  const root = await composedWeb(t);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  for (const [width, colorScheme] of [[1280, "light"], [375, "dark"]]) {
    await t.test(`${width}px (${colorScheme})`, async t => {
      const origin = await serve(t, root);
      const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme, locale: "ja-JP" });
      t.after(() => context.close());
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      const main = page.getByRole("main");
      const heading = name => main.getByRole("heading", { level: 1, name, exact: true });
      const banner = page.getByText("合成のお知らせ", { exact: true });
      const confirmation = page.getByRole("dialog", { name: "保存していない変更があります" });
      const view = () => new URL(page.url()).searchParams.get("view");

      await page.goto(origin);
      await page.getByText("時間記録の組織を選んでいません").waitFor();
      assert.equal(await page.getByRole("main").count(), 1);
      await banner.waitFor();
      assert.equal(await main.getByRole("link", { name: "接続を開く" }).getAttribute("href"), "/?view=connections");
      assert.equal(await page.getByRole("link", { name: /デモ/ }).count(), 0);
      if (width === 375) await page.getByRole("button", { name: "メニューを開く" }).press("Enter");
      const menu = page.getByRole("navigation", { name: "メニュー" });
      assert.deepEqual(await menu.getByRole("link").allInnerTexts(), ["ホーム", "稼働一覧", "未登録時間", "案件の所属", "再試行の例",
        "拡張ページの例", "報告書の下書き", "遅いページの例", "接続", "端末", "クライアント別の拡張機能", "メール"]);
      const menuText = await menu.innerText();
      const order = ["稼働\\n", "取引先と案件", "請求", "報告書", "設定"].map(name => menuText.search(name));
      assert.deepEqual(order, order.toSorted((a, b) => a - b));
      assert.ok(!order.includes(-1));

      await t.test("moves without a page load and keeps focus, title and history together", async () => {
        await page.evaluate(() => { window.sameDocument = true; });
        await openPage(page, "接続");
        await headingFocused(page, "接続");
        assert.equal(await page.title(), "接続 | 案件管理システム");
        await main.getByRole("heading", { level: 2, name: "接続先の例", exact: true }).waitFor();
        await page.getByText("接続先は未設定です").waitFor();
        await page.getByText("失敗する接続先の例を表示できません").waitFor();
        await page.getByText("選べる組織がありません").waitFor();
        await banner.waitFor();
        await openPage(page, "メール");
        await headingFocused(page, "メール");
        // Focus moved without a key press, as assistive technology does, survives a later change of the page.
        await account(page).focus();
        await page.evaluate(() => new Promise(done => {
          document.querySelector("main").append(document.createElement("i"));
          requestAnimationFrame(() => requestAnimationFrame(done));
        }));
        assert.ok(await account(page).evaluate(el => el === document.activeElement));
        await page.goBack();
        await headingFocused(page, "接続");
        await page.goForward();
        await headingFocused(page, "メール");
        assert.equal(await page.title(), "メール | 案件管理システム");
        assert.ok(await page.evaluate(() => window.sameDocument && document.documentElement.scrollWidth <= innerWidth));
      });

      await t.test("lists the settings pages of this composition in the header", async () => {
        await page.getByRole("banner").getByRole("button", { name: "設定", exact: true }).press("Enter");
        assert.deepEqual(await page.getByRole("menuitem").allInnerTexts(), ["接続", "端末", "クライアント別の拡張機能", "メール"]);
        await page.getByRole("menuitem", { name: "メール" }).press("Enter");
        await headingFocused(page, "メール");
      });

      await t.test("asks before unsaved input is lost", async () => {
        await openPage(page, "拡張ページの例");
        await headingFocused(page, "拡張ページの例");
        const note = page.getByRole("textbox", { name: "メモ" });
        await note.fill("架空の入力");
        await openPage(page, "接続");
        await confirmation.waitFor();
        assert.equal(await confirmation.evaluate(el => getComputedStyle(el).backgroundColor), colorScheme === "dark" ? "rgb(22, 29, 38)" : "rgb(255, 255, 255)");
        await page.keyboard.press("Escape");
        await confirmation.waitFor({ state: "detached" });
        assert.equal(await note.inputValue(), "架空の入力");
        await account(page).focus();
        await page.keyboard.press("/");
        await page.keyboard.type("メール");
        await page.getByRole("option", { name: "メール" }).waitFor();
        await page.keyboard.press("Enter");
        await confirmation.waitFor();
        await page.keyboard.press("Escape");
        await confirmation.waitFor({ state: "detached" });
        assert.equal(await note.inputValue(), "架空の入力");
        await page.goBack();
        await confirmation.waitFor();
        await confirmation.getByRole("button", { name: "編集を続ける" }).press("Enter");
        assert.equal(view(), "example-page");
        assert.equal(await note.inputValue(), "架空の入力");
        const unload = page.waitForEvent("dialog");
        await page.evaluate(() => { setTimeout(() => location.reload()); });
        const dialog = await unload;
        assert.equal(dialog.type(), "beforeunload");
        await dialog.dismiss();
        assert.equal(await note.inputValue(), "架空の入力");
        await page.goBack();
        await confirmation.waitFor();
        await confirmation.getByRole("button", { name: "破棄して移動" }).press("Enter");
        await headingFocused(page, "メール");
        assert.equal(view(), "mail");
        await openPage(page, "接続");
        await headingFocused(page, "接続");
        assert.equal(await confirmation.count(), 0);
      });

      await t.test("keeps asking after a failed logout", async () => {
        await openPage(page, "拡張ページの例");
        await headingFocused(page, "拡張ページの例");
        const note = page.getByRole("textbox", { name: "メモ" });
        await note.fill("残す入力");
        await page.route(origin + "/auth/logout", route => route.fulfill({ status: 503 }), { times: 1 });
        await logout(page);
        await confirmation.getByRole("button", { name: "破棄して移動" }).press("Enter");
        await page.getByText("ログアウトできません。再度お試しください。").waitFor();
        assert.equal(await note.inputValue(), "残す入力");
        await openPage(page, "接続");
        await confirmation.getByRole("button", { name: "編集を続ける" }).press("Enter");
        assert.equal(await note.inputValue(), "残す入力");
        const unload = page.waitForEvent("dialog");
        await page.evaluate(() => { setTimeout(() => location.reload()); });
        await (await unload).dismiss();
        await openPage(page, "接続");
        await confirmation.getByRole("button", { name: "破棄して移動" }).press("Enter");
        await headingFocused(page, "接続");
      });

      await t.test("goes back to an entry with a fragment", async () => {
        await openPage(page, "拡張ページの例");
        const note = page.getByRole("textbox", { name: "メモ" });
        await note.fill("残る入力");
        await page.getByRole("link", { name: "メモの説明へ" }).press("Enter");
        await page.waitForFunction(() => location.hash === "#example-note");
        // The fragment is on the same page, so nothing is lost and nothing is asked, in either direction.
        await page.goBack();
        await page.waitForFunction(() => !location.hash);
        await page.goForward();
        await page.waitForFunction(() => location.hash === "#example-note");
        assert.equal(await confirmation.count(), 0);
        assert.equal(await note.inputValue(), "残る入力");
        await note.fill("");
        await openPage(page, "接続");
        await headingFocused(page, "接続");
        await page.goBack();
        await headingFocused(page, "拡張ページの例");
        assert.equal(new URL(page.url()).hash, "#example-note");
        assert.equal(view(), "example-page");
        // Another visit of the same page holds its own input. Going back from it to the fragment asks first.
        await openPage(page, "拡張ページの例");
        await page.waitForFunction(() => !location.hash);
        await headingFocused(page, "拡張ページの例");
        await note.fill("別の入力");
        await page.goBack();
        await confirmation.getByRole("button", { name: "編集を続ける" }).press("Enter");
        assert.equal(await note.inputValue(), "別の入力");
        assert.equal(new URL(page.url()).hash, "");
        await page.goBack();
        await confirmation.getByRole("button", { name: "破棄して移動" }).press("Enter");
        await page.waitForFunction(() => location.hash === "#example-note");
        await headingFocused(page, "拡張ページの例");
        assert.equal(await note.inputValue(), "");
      });

      await t.test("leaves no previous page alive under the address of a slow one", async () => {
        await openPage(page, "拡張ページの例");
        await page.waitForURL(/turn=/);
        await page.evaluate(() => {
          window.writes = [];
          const replace = history.replaceState;
          history.replaceState = function (state, unused, url) {
            if (url) window.writes.push([new URLSearchParams(location.search).get("view"), String(url)]);
            return replace.call(this, state, unused, url);
          };
        });
        await page.getByRole("link", { name: "遅いページへ" }).press("Enter");
        await page.getByText("遅いページの例を読み込み中").waitFor();
        assert.equal(await heading("拡張ページの例").count(), 0);
        await page.getByText("読み込みを終えました").waitFor();
        assert.equal(page.url(), origin + "/?view=example-slow");
        assert.deepEqual(await page.evaluate(() => window.writes.filter(([view]) => view !== "example-page")), []);
        await headingFocused(page, "遅いページの例");
      });

      await t.test("keeps a failed page inside the shell and retries it", async () => {
        await openPage(page, "再試行の例");
        const failure = page.getByText("再試行の例を表示できません");
        const retry = main.getByRole("button", { name: "再試行", exact: true });
        await failure.waitFor();
        await retry.press("Enter");
        await page.getByText("再試行の例を読み込み中").waitFor({ state: "detached" });
        await failure.waitFor();
        await retry.press("Enter");
        await page.getByText("読み込みを終えました").waitFor();
      });

      await t.test("has no address for hidden, demo and unknown pages", async () => {
        for (const path of ["/?view=mcp", "/?view=example-missing"]) {
          await page.goto(origin + path);
          await heading("ページが見つかりません").waitFor();
          assert.equal(await page.title(), "ページが見つかりません | 案件管理システム");
        }
        await main.getByRole("link", { name: "ホームを開く" }).press("Enter");
        await headingFocused(page, "稼働の概要");
        await page.goto(origin + "/?demo");
        await page.getByText("時間記録の組織を選んでいません").waitFor();
        await page.goto(origin + "/?view=settings&section=mail");
        await heading("メール").waitFor();
        await page.goto(origin + "/?view=settings");
        await heading("接続").waitFor();
      });

      await t.test("links to the device app of this composition", async () => {
        await page.route("**/v1/{devices,workspaces}", route => route.fulfill({ json: { devices: [], workspaces: [] } }));
        await page.route("**/v1/devices/pairings", route => route.fulfill({ status: 201, json: { code: "7K3M-9QRT-0VWX-1YZ2-4ABC", expiresAt: "2026-02-02T00:10:00Z" } }));
        await openPage(page, "端末");
        await main.getByRole("button", { name: "端末を追加", exact: true }).press("Enter");
        const link = page.getByRole("dialog", { name: "端末を追加" }).getByRole("link", { name: /配布ページを開く/ });
        assert.equal(await link.getAttribute("href"), "https://example.test/device-app");
        await page.getByText("7K3M-9QRT-0VWX-1YZ2-4ABC", { exact: true }).waitFor();
        await page.keyboard.press("Escape");
      });

      await t.test("signs out from the header on any page", async () => {
        await openPage(page, "メール");
        await logout(page);
        await page.getByText("ログインしていません").waitFor();
        assert.equal(await account(page).count(), 0);
        assert.equal(await page.getByRole("banner").getByRole("button").count(), 0);
        assert.equal(await main.locator('form[action="/auth/login"]').count(), 1);
      });
    });
  }
});
