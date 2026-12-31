import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { account, headingFocused } from "./controls.mjs";

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const period = clientId => [{ from: "2025-01-01", untilExclusive: null, clientId }];
const directory = {
  scope: { organizationId: "o", memberId: "m", connectionId: "c" }, localDate: "2025-12-24", timeZone: "Asia/Tokyo",
  clients: [{ id: "client-a", name: "A社", archived: false }, { id: "client-b", name: "B社", archived: false }],
  projects: Array.from({ length: 12 }, (_, n) => ({ id: "project-" + n, name: "案件" + (n + 1), archived: false,
    observedClientId: "client-a", defaultBillable: true, version: 1, periods: period("client-a") })),
};

/** The ordinary Web in front of an API whose project list can be made to fail. */
async function serve(t) {
  const api = { projects: "ready", reads: 0 };
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    const json = (status, body) => res.writeHead(status, { "Content-Type": "application/json", ETag: '"synthetic"' }).end(JSON.stringify(body));
    if (pathname === "/v1/settings") return json(200, { organizations: [], organizationId: null });
    if (pathname === "/v1/projects") {
      api.reads++;
      if (api.projects === "ready") return json(200, directory);
      return json(api.projects === "guest" ? 401 : 503, { code: api.projects });
    }
    if (pathname.startsWith("/v1/")) return json(503, { code: "unavailable" });
    if (pathname === "/api/health") return res.end("ok");
    const body = await readFile(join("apps/web/dist", pathname === "/" ? "index.html" : pathname)).catch(() => null);
    if (!body) return res.writeHead(404).end();
    res.setHeader("Content-Type", types[extname(pathname)] ?? types[".html"]).end(body);
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise(done => { server.close(done); server.closeAllConnections(); }));
  return { api, origin: "http://127.0.0.1:" + server.address().port };
}

test("the header finds and opens pages, clients and projects", { timeout: 90_000 }, async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  for (const [width, colorScheme] of [[1280, "light"], [768, "dark"], [375, "dark"]]) {
    await t.test(`${width}px (${colorScheme})`, async t => {
      const { api, origin } = await serve(t);
      const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme, locale: "ja-JP" });
      t.after(() => context.close());
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      const header = page.getByRole("banner");
      const field = header.getByRole("search").locator("input");
      const option = name => page.getByRole("option", { name });
      const opener = header.getByRole("button", { name: "検索を開く" });
      const focused = locator => locator.evaluate(element => element === document.activeElement);
      const narrow = width === 375;

      await t.test("starts with / and closes with Escape", async () => {
        await page.goto(origin + "/?view=connections");
        await header.getByRole("link", { name: "案件管理システム" }).waitFor();
        assert.equal(await field.isVisible(), !narrow);
        assert.equal(await opener.isVisible(), narrow);
        assert.equal(api.reads, 0);
        await page.keyboard.press("/");
        await option("稼働一覧").waitFor();
        await page.getByText("取引先名と案件名でも検索できます。").waitFor();
        assert.equal(await field.inputValue(), "");
        // The second one belongs to the text.
        await page.keyboard.type("1/2");
        assert.equal(await field.inputValue(), "1/2");
        await page.getByText("「1/2」に一致するものはありません。").waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("listbox").waitFor({ state: "detached" });
        if (narrow) {
          await field.waitFor({ state: "hidden" });
          assert.ok(await focused(opener));
          await opener.press("Enter");
          await field.waitFor();
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          await header.getByRole("button", { name: "検索を閉じる" }).press("Enter");
          assert.ok(await focused(opener));
        } else {
          await page.keyboard.press("Escape");
          assert.equal(await field.inputValue(), "");
        }
      });

      await t.test("opens a page with Enter and a project with the arrow keys", async () => {
        await page.goto(origin + "/?view=connections");
        await account(page).waitFor();
        await page.keyboard.press("/");
        await page.keyboard.type("めーる");
        await page.getByText("「めーる」に一致するものはありません。").waitFor();
        await field.fill("メー");
        await option("メール").waitFor();
        await field.press("Enter");
        await headingFocused(page, "メール");
        await page.keyboard.press("/");
        await page.keyboard.type("案件");
        await page.getByText("ほかに 4 件あります。名前を続けて入力してください。").waitFor();
        await field.fill("案件１２");
        await option("案件12").waitFor();
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Enter");
        const edit = page.getByRole("button", { name: "案件12の所属を編集" });
        await edit.waitFor();
        await page.waitForFunction(() => document.activeElement.getAttribute("aria-label") === "案件12の所属を編集");
        assert.equal(new URL(page.url()).search, "?view=projects&project=project-11");
        assert.equal(await field.inputValue(), "");
        await page.waitForFunction(() => {
          const element = document.activeElement;
          const { top, bottom } = element.getBoundingClientRect();
          return top > document.querySelector("header").getBoundingClientRect().bottom && bottom < innerHeight;
        });
        if (narrow) for (const button of [account(page), opener]) {
          const { width, height } = await button.boundingBox();
          assert.ok(width >= 44 && height >= 44);
        }
        // An open dialog has to be answered first.
        await edit.press("Enter");
        await page.getByRole("dialog", { name: "案件の所属を編集" }).waitFor();
        await page.getByRole("button", { name: "取消" }).focus();
        await page.keyboard.press("/");
        assert.ok(!await field.isVisible() || !await focused(field));
        await page.goBack();
        await headingFocused(page, "メール");
      });

      await t.test("opens a client", async () => {
        await page.goto(origin + "/?view=connections");
        await account(page).waitFor();
        await page.keyboard.press("/");
        await page.keyboard.type("b社");
        await option("B社").click();
        await headingFocused(page, "稼働一覧");
        assert.equal(new URL(page.url()).search, "?view=work&client=client-b");
      });

      await t.test("keeps the pages when the names cannot be read", async () => {
        await page.goto(origin + "/?view=connections");
        await account(page).waitFor();
        api.projects = "unconnected";
        await page.keyboard.press("/");
        await page.getByText("取引先と案件は、「接続」で組織を選ぶと検索できます。").waitFor();
        await field.press("Escape");
        await page.goto(origin + "/?view=connections");
        await account(page).waitFor();
        api.projects = "failed";
        await page.keyboard.press("/");
        await page.keyboard.type("A社");
        await page.getByText("取引先と案件を取得できません。").waitFor();
        await field.fill("メール");
        await option("メール").waitFor();
        await field.fill("A社");
        api.projects = "ready";
        await page.getByText("再試行", { exact: true }).click();
        await option("A社").first().waitFor();
      });

      await t.test("keeps only the name once the session has ended", async () => {
        api.projects = "guest";
        await page.goto(origin + "/?view=connections");
        await account(page).waitFor();
        await page.keyboard.press("/");
        await header.getByRole("search").waitFor({ state: "detached" });
        assert.equal(await account(page).count(), 0);
        await header.getByRole("link", { name: "案件管理システム" }).waitFor();
        api.projects = "ready";
      });

      await t.test("searches only what a demo can open", async () => {
        const before = api.reads;
        await page.goto(origin + "/?demo");
        await header.getByText("デモ", { exact: true }).waitFor();
        assert.equal(await account(page).count(), 0);
        await page.keyboard.press("/");
        await option("稼働一覧").waitFor();
        assert.equal(await page.getByRole("option").count(), 2);
        assert.equal(api.reads, before);
      });
    });
  }
});
