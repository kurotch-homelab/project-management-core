import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { withDeadline } from "./deadline.mjs";
import { revalidate } from "./foreground.mjs";
import { createInterface } from "node:readline";
import test from "node:test";
import { checkSettings } from "./settings.mjs";
import { chromium } from "playwright-core";
import { headingFocused, openPage } from "./controls.mjs";
import { checkBulkConfirmation, checkBulkInterruptions, checkEarlierStart } from "./project-bulk.mjs";
import { checkRemovedClient } from "./project-client-removal.mjs";
import { checkProjectConflict, checkProjectScopeRecovery } from "./project-history-conflict.mjs";
import { checkProjectHistory } from "./project-history.mjs";
import { checkWorkContracts } from "./work-contracts.mjs";
import { checkDraftRecovery, checkExampleIsolation, checkUndetermined } from "./work-contract-refresh.mjs";
import { checkBaselineDescriptions, checkCandidateReturn, checkDashboard } from "./home-dashboard.mjs";

function unexpectedApiRequests(context, projects) {
  const unexpected = [];
  context.on("request", request => {
    const { pathname } = new URL(request.url());
    if (!pathname.startsWith("/v1/")) return;
    const view = new URL(request.frame().url());
    if (pathname === "/v1/settings" && request.method() === "GET" && view.pathname === "/" &&
        !view.search && !projects) return;
    if (projects && pathname === "/v1/projects" && ["GET", "PUT"].includes(request.method())
      && new URL(request.frame().url()).searchParams.get("view") === "projects") return;
    // A signed-in page asks once whether an extension offers reports.
    if (projects && pathname === "/v1/extensions" && request.method() === "GET" && view.searchParams.get("view") === "projects") return;
    unexpected.push(`${request.method()} ${pathname}`);
  });
  return unexpected;
}

async function newPage(t, browser, origin, width, colorScheme, { projects = false } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme, locale: "ja-JP" });
  context.setDefaultTimeout(8000);
  t.after(() => context.close());
  const external = [];
  const unexpected = unexpectedApiRequests(context, projects);
  t.after(() => assert.deepEqual(unexpected, []));
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    external.push(url.href);
    return route.abort();
  });
  t.after(() => assert.deepEqual(external, []));
  return context.newPage();
}

test("the built Web supports dashboard navigation and API recovery", { timeout: 120_000 }, async (t) => {
  const server = spawn(process.execPath, ["apps/server/dist/main.js"], {
    env: { ...process.env, PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => server.kill());
  const output = createInterface({ input: server.stdout });
  const { value: origin } = await output[Symbol.asyncIterator]().next();
  assert.match(origin ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());

  await t.test("revalidation reports HTTP failure before the response body ends", { timeout: 12_000 }, async t => {
    const server = createServer((req, res) => {
      if (req.url === "/settings") {
        res.writeHead(503, { "Content-Type": "text/plain" });
        res.write("pending");
      } else {
        res.setHeader("Content-Type", "text/html");
        res.end('<output>ready</output><script>onfocus = async () => { document.querySelector("output").textContent = (await fetch("/settings")).status; }</script>');
      }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      return closed;
    });
    const url = "http://127.0.0.1:" + server.address().port;
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.goto(url);
    assert.equal(await withDeadline(revalidate(page, "focus", url + "/settings"), "Revalidation waited for the 503 body"), 503);
    await page.getByText("503", { exact: true }).waitFor({ timeout: 3000 });
  });

  await t.test("the browser-only request check detects unexpected reads and writes", async t => {
    const context = await browser.newContext();
    t.after(() => context.close());
    const unexpected = unexpectedApiRequests(context, false);
    const page = await context.newPage();
    await page.goto(origin + "/?demo&view=extensions");
    await page.getByRole("button", { name: "今月の実績 120h", exact: true }).waitFor();
    await page.route("**/v1/**", route => route.fulfill({ status: 204 }));
    await page.evaluate(async () => {
      await fetch("/v1/projects");
      await fetch("/v1/monthly-contracts", { method: "PUT" });
    });
    assert.deepEqual(unexpected, ["GET /v1/projects", "PUT /v1/monthly-contracts"]);
  });

  for (const [width, colorScheme] of [[1280, "light"], [1280, "dark"], [375, "light"], [375, "dark"]]) {
    await t.test(`viewport ${width}px (${colorScheme})`, async (t) => {
      const page = await newPage(t, browser, origin, width, colorScheme);
      await page.clock.install();

      assert.equal((await page.request.get(origin + "/demo?view=work&month=2025-12")).status(), 404);
      await page.goto(origin);
      const table = page.getByRole("table", { name: "サービスの状態" });
      const row = table.getByRole("row", { name: /本体 API/ });
      await row.getByText("稼働中").waitFor();
      assert.equal(await table.getByRole("row").count(), 2);
      assert.equal(await row.getByRole("rowheader").textContent(), "本体 API");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

      assert.equal(await page.getByText("3h超過見込み").count(), 0);
      const demo = page.getByRole("link", { name: "稼働デモを開く" });
      await demo.focus();
      await page.keyboard.press("Enter");
      await page.waitForURL(`${origin}/?demo`);
      await row.getByText("稼働中").waitFor();
      await headingFocused(page, "稼働の概要");
      await checkDashboard(page, width);
      await page.goBack();
      await demo.waitFor();
      await demo.focus();
      const retry = page.getByRole("button", { name: "再確認" });
      await page.keyboard.press("Tab");
      assert.ok(await retry.evaluate((button) => button === document.activeElement));
      const health = `${origin}/api/health`;
      await page.route(health, (route) => route.fulfill({ status: 503, body: "" }));
      await page.keyboard.press("Enter");
      await row.getByText("取得できません").waitFor();

      await page.unroute(health);
      await retry.press("Enter");
      await row.getByText("稼働中").waitFor();

      // Hold one request past its deadline. The next check goes to the real API.
      const held = Promise.withResolvers();
      await page.route(health, (route) => held.resolve(route), { times: 1 });
      await page.keyboard.press("Enter");
      const heldRoute = await held.promise;
      await row.getByText("確認中").waitFor();
      await page.clock.fastForward(5_000);
      await row.getByText("取得できません").waitFor();

      const recovery = page.waitForResponse(health);
      await page.keyboard.press("Enter");
      assert.equal(await (await recovery).text(), "ok");
      await row.getByText("稼働中").waitFor();
      await heldRoute.fulfill({ status: 503, body: "" });
      await page.clock.fastForward(5_000);
      assert.ok(await row.getByText("稼働中").isVisible());

      await page.goto(`${origin}/?demo`);
      await t.test("focused actual buttons expose their baseline hours", () => checkBaselineDescriptions(page));
      await t.test("keyboard dismissal restores each candidate dialog in order", () => checkCandidateReturn(page));
      await t.test("monthly work and versioned contracts", () => checkWorkContracts(page, origin, width));
      for (const [name, check] of [
        ["undetermined clients remain reachable under the adjustment filter", checkUndetermined],
        ["a draft survives failed refreshes and retains its original version", checkDraftRecovery],
        ["state examples and normal contracts can be edited independently", checkExampleIsolation],
      ]) {
        await t.test(name, async (t) => check(await newPage(t, browser, origin, width, colorScheme), origin));
      }
    });
  }
});

test("extension example home and direct links stay within its available routes", async t => {
  const server = spawn(process.execPath, ["apps/server/dist/main.js", "--extension-example"], {
    env: { PORT: "0" }, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => server.kill());
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  for (const expected of ["screen 実績 100800 秒", 'api {"actualSeconds":100800}', "job a 2025-12 の確認完了"]) {
    assert.equal((await lines.next()).value, expected);
  }
  const { value: origin } = await lines.next();
  assert.match(origin ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  for (const [width, mode] of [[375, "light"], [375, "dark"], [1280, "light"], [1280, "dark"]]) {
    await t.test(`${width}px (${mode})`, async t => {
      const page = await newPage(t, browser, origin, width, mode);
      const privateRequests = [];
      page.on("request", request => {
        const { pathname } = new URL(request.url());
        if (pathname.startsWith("/v1/") || pathname.startsWith("/auth/")) privateRequests.push(pathname);
      });
      for (const path of ["/", "/?view=settings", "/?view=projects", "/?view=extensions"]) {
        await page.goto(origin + path);
        await page.getByRole("row", { name: /本体 API/ }).getByText("稼働中").waitFor();
        assert.ok(await page.getByRole("link", { name: "稼働デモを開く" }).isVisible());
        for (const name of ["接続", "案件の所属"]) {
          assert.equal(await page.getByRole("link", { name, exact: true }).count(), 0);
        }
      }
      await page.getByRole("link", { name: "稼働デモを開く" }).press("Enter");
      const actual = page.getByRole("button", { name: "今月の実績 120h", exact: true });
      await actual.waitFor();
      await page.getByRole("link", { name: "稼働一覧を開く" }).press("Enter");
      await page.getByRole("button", { name: "A社の内訳" }).press("Enter");
      await page.getByRole("dialog", { name: "A社 · 2025-12 の内訳" }).waitFor();
      await page.keyboard.press("Escape");
      await openPage(page, "ホーム");
      await actual.waitFor();
      assert.equal((await page.request.get(origin + "/demo")).status(), 404);
      assert.deepEqual(privateRequests, []);
    });
  }
});

test("owner settings on the built server", { timeout: 90_000 }, checkSettings);
test("project history in a dedicated single-user fixture", { timeout: 90_000 }, async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  for (const [name, check] of [
    ["affiliation", checkProjectHistory], ["two-tab conflict", checkProjectConflict], ["scope and retry", checkProjectScopeRecovery],
  ]) {
    for (const [width, mode] of [[1280, "light"], [375, "dark"]]) {
      await t.test(`${name} at ${width}px (${mode})`, async t => {
        const server = spawn(process.execPath, ["apps/server/dist/main.js"], {
          env: { ...process.env, PORT: "0", PROJECTS_DEMO: "1" }, stdio: ["ignore", "pipe", "inherit"],
        });
        t.after(() => server.kill());
        const { value: origin } = await createInterface({ input: server.stdout })[Symbol.asyncIterator]().next();
        assert.match(origin ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
        await check(await newPage(t, browser, origin, width, mode, { projects: true }), origin);
      });
    }
  }
  for (const [width, mode] of [[1280, "light"], [375, "dark"]]) {
    for (const [name, check] of [["bulk confirmation", checkBulkConfirmation], ["interrupted bulk confirmation", checkBulkInterruptions],
      ["earlier start in bulk", checkEarlierStart]]) {
      await t.test(`${name} at ${width}px (${mode})`, async t =>
        check(t, origin => newPage(t, browser, origin, width, mode, { projects: true })));
    }
    await t.test(`removed draft client at ${width}px (${mode})`, async t =>
      checkRemovedClient(t, origin => newPage(t, browser, origin, width, mode, { projects: true })));
  }
});
