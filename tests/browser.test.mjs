import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import test from "node:test";
import { chromium } from "playwright-core";

test("the built Web serves one live API row and supports keyboard retry", { timeout: 60_000 }, async (t) => {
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

  for (const [width, colorScheme] of [[1280, "light"], [375, "dark"]]) {
    await t.test(`viewport ${width}px (${colorScheme})`, async (t) => {
      const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme, locale: "ja-JP" });
      t.after(() => page.close());
      page.setDefaultTimeout(8000);
      const external = [];
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        external.push(url.href);
        return route.abort();
      });

      await page.goto(origin);
      const table = page.getByRole("table", { name: "サービスの状態" });
      const row = table.getByRole("row", { name: /本体 API/ });
      await row.getByText("稼働中").waitFor();
      assert.equal(await table.getByRole("row").count(), 2);
      assert.equal(await row.getByRole("rowheader").textContent(), "本体 API");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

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
      assert.deepEqual(external, []);
    });
  }
});
