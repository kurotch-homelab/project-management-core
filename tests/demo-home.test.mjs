import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";
import { chromium } from "playwright-core";

// Run with the temporary PostgreSQL socket created by with-demo-db.sh.
test("the explicit demo home keeps keyboard navigation inside the synthetic demo", async t => {
  const server = spawn(process.execPath, ["apps/server/dist/main.js", "--demo", process.env.PGHOST], {
    env: { ...process.env, PORT: "0" }, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => server.kill());
  const [origin] = await once(createInterface({ input: server.stdout }), "line");
  assert.equal((await fetch(origin + "/v1/candidates")).status, 404);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  for (const width of [375, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const ownerRequests = [];
    page.on("request", req => {
      const path = new URL(req.url()).pathname;
      if (path === "/v1/candidates" || path === "/v1/settings" || path.startsWith("/v1/extensions") || path === "/v1/mcp-settings" || path === "/mcp") ownerRequests.push(path);
    });
    for (const path of ["/", "/?view=settings", "/demo?view=extensions", "/demo?view=mcp"]) {
      await page.goto(origin + path);
      const actual = page.getByRole("button", { name: "今月の実績 120h", exact: true });
      await actual.press("Enter");
      await page.getByRole("dialog", { name: "今月の実績内訳" }).waitFor();
      await page.keyboard.press("Escape");
      assert.equal(await page.getByRole("link", { name: "接続設定" }).count(), 0);
    }
    assert.deepEqual(ownerRequests, []);
    await page.close();
  }
});
