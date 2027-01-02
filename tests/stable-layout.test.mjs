import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const example = async name => JSON.parse(await readFile("spec/v1/examples/" + name));
const scope = { memberId: "member-self", organizationId: "demo-org", connectionId: "demo-source" };
const registration = await example("registration/status.json");
const contracts = await example("contracts/response.json");
const answers = {
  "/v1/settings": { organizations: ["demo-org"], organizationId: "demo-org" },
  "/v1/time-summary": await example("summary/with-candidates.json"),
  "/v1/monthly-contracts": contracts,
  "/v1/projects": await example("projects/directory.json"),
  "/v1/registration": { ...registration, scope: { ...registration.scope, ...scope } },
  "/v1/extensions": await example("extensions/directory.json"),
  "/v1/devices": await example("devices/directory.json"),
  "/v1/workspaces": await example("devices/workspaces.json"),
  "/v1/settings/mail": await example("mail/preferences.json"),
  "/v1/mcp-settings": await example("mcp/settings.json"),
  "/v1/report-settings/a/report-example": await example("reports/settings.json"),
  "/v1/reports/a/report-example/2025-12": await example("reports/generation.json"),
};
const pages = ["home", "work", "candidates", "projects", "report-drafts", "connections", "devices", "extensions", "mail", "mcp"];
/** Answers arrive one after another, in an order that differs from the order of the questions. */
const delays = [180, 60, 240, 120, 30];

async function built(t, composition) {
  if (!composition) return "apps/web/dist";
  const { build } = await import("vite");
  const outDir = await mkdtemp(join(tmpdir(), "composed-web-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  await build({ root: "apps/web", logLevel: "error", build: { outDir, emptyOutDir: true }, plugins: [{
    name: "synthetic-composition", enforce: "pre",
    resolveId: (id, importer) => id === "./extensions" && importer?.replaceAll("\\", "/").includes("apps/web/src/")
      ? resolve("tests/composition", composition) : null,
  }] });
  return outDir;
}

async function serve(t, root) {
  const state = { mode: "ready", extensions: answers["/v1/extensions"] };
  let asked = 0;
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname.startsWith("/v1/") || pathname === "/api/health") {
      await new Promise(done => setTimeout(done, delays[asked++ % delays.length]));
      if (pathname === "/api/health") return res.end("ok");
      const body = pathname === "/v1/extensions" ? state.extensions : state.answers?.[pathname] ?? answers[pathname];
      const status = state.mode === "guest" ? 401 : state.mode === "failed" || !body ? 503 : 200;
      return res.writeHead(status, { "Content-Type": "application/json", ETag: '"synthetic"', "Contract-Edit-Scope": "0".repeat(64),
        "Extension-View-Scope": "synthetic", "Project-View-Scope": "synthetic" }).end(JSON.stringify(status === 200 ? body : { code: "unavailable" }));
    }
    const body = await readFile(join(root, pathname === "/" ? "index.html" : pathname)).catch(() => null);
    if (!body) return res.writeHead(404).end();
    res.setHeader("Content-Type", types[extname(pathname)] ?? types[".html"]).end(body);
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise(done => { server.close(done); server.closeAllConnections(); }));
  return { state, origin: "http://127.0.0.1:" + server.address().port };
}

/** Runs in the page before anything else. Looks in every frame where the menu and the headings are. */
function watch() {
  const first = new Map();
  window.layout = { moved: [], seen: first, calm: 0 };
  let waiting = 0;
  const original = window.fetch;
  window.fetch = (...request) => {
    waiting++;
    window.layout.calm = 0;
    return original(...request).finally(() => { waiting--; });
  };
  (function look() {
    const count = new Map();
    for (const element of document.querySelectorAll('nav a, main :is(h1, h2, h3)')) {
      const { x, y } = element.getBoundingClientRect();
      // The component library keeps copies far outside the screen to measure them.
      if (x < -1000 || element.closest("dialog") || !element.checkVisibility({ visibilityProperty: true })) continue;
      const menu = element.closest('nav[aria-label="メニュー"]');
      const name = (!element.matches("a") ? element.localName : menu ? "menu" : "breadcrumb") + " " + element.textContent;
      const nth = count.get(name) ?? 0;
      count.set(name, nth + 1);
      const key = name + (nth ? ` #${nth + 1}` : "");
      // The menu and the narrow bar of the breadcrumb stay on the screen while the page scrolls. The headings move with the page.
      const scrolled = menu || (element.matches("a") && innerWidth < 689) ? 0 : scrollY;
      const place = [Math.round(x), Math.round(y + scrolled)];
      if (!first.has(key)) first.set(key, place);
      else if (String(first.get(key)) !== String(place)) {
        window.layout.moved.push(`${key}: ${first.get(key)} -> ${place}`);
        first.set(key, place);
      }
    }
    const reading = waiting > 0 || !document.querySelector("main h1") || document.querySelector('main [data-loading="page"]');
    window.layout.calm = reading ? 0 : window.layout.calm + 1;
    requestAnimationFrame(look);
  })();
}

/** The page has nothing left to read, and that for some frames, so that everything which follows from it is drawn. */
const settled = page => page.waitForFunction(() => window.layout.calm > 15);

for (const composition of [null, "late.ts"]) test(`the menu and the headings stay where they first appear (${composition ?? "no extensions"})`, { timeout: 240_000 }, async t => {
  const root = await built(t, composition);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH,
    // A scrollbar that takes room is the usual one on Windows. Playwright hides it otherwise.
    ignoreDefaultArgs: ["--hide-scrollbars"] });
  t.after(() => browser.close());
  for (const width of [1280, 375]) for (const mode of ["ready", "failed", "guest"]) await t.test(`${width}px, ${mode}`, { concurrency: 6 }, async t => {
    const { state, origin } = await serve(t, root);
    state.mode = mode;
    const context = await browser.newContext({ viewport: { width, height: 800 }, locale: "ja-JP" });
    t.after(() => context.close());
    context.setDefaultTimeout(8000);
    await context.addInitScript(watch);
    const ids = [...pages, ...(composition ? ["example-reports"] : [])];
    await Promise.all(ids.map(id => t.test(id, async () => {
      const page = await context.newPage();
      await page.goto(origin + "/" + (id === "home" ? "" : "?view=" + id));
      // A narrow screen shows the menu on demand. Open it while the page is still being read.
      if (width === 375) await page.getByRole("button", { name: "メニューを開く" }).press("Enter");
      await settled(page);
      if (composition) {
        await page.getByText("遅いお知らせ").waitFor({ state: "attached" });
        await page.getByText("お知らせを表示できません").waitFor({ state: "attached" });
        await settled(page);
      }
      const seen = await page.evaluate(() => [...window.layout.seen.keys()]);
      assert.ok(seen.some(key => key.startsWith("h1 ")));
      for (const name of ["ホーム", "報告書の下書き", "MCP連携"]) assert.ok(seen.includes("menu " + name));
      // Look at the end of the page, as an owner does who comes back to it.
      if (width === 375) await page.getByRole("button", { name: "メニューを閉じる" }).press("Enter");
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      const scrolled = await page.evaluate(() => scrollY);
      assert.ok(mode !== "ready" || id !== "home" || scrolled > 0);
      const loaded = await page.evaluate(() => window.layout.moved);
      // Every page reads again when the owner comes back to it.
      await page.evaluate(() => { window.layout.moved = []; window.dispatchEvent(new Event("focus")); });
      await settled(page);
      const again = await page.evaluate(() => window.layout.moved);
      const kept = await page.evaluate(() => scrollY);
      if (composition && id === "home" && mode === "ready") {
        // Notices lie over the end of the screen, but never over what has the focus.
        const hidden = await page.evaluate(() => [...document.querySelectorAll(".shell-page :is(button, a)")].filter(element => {
          scrollTo(0, 0);
          element.focus();
          return element.getBoundingClientRect().bottom > document.querySelector(".shell-notices").getBoundingClientRect().top + 1;
        }).map(element => element.textContent));
        assert.deepEqual(hidden, []);
      }
      await page.close();
      assert.deepEqual({ loaded, again, kept }, { loaded: [], again: [], kept: scrolled });
    })));
  });
});

/** The device page stays on screen while it reads again, so nothing it says may need more or less room afterwards. */
test("time and other answers move nothing on the device page", { timeout: 120_000 }, async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, ignoreDefaultArgs: ["--hide-scrollbars"] });
  t.after(() => browser.close());
  const { state, origin } = await serve(t, "apps/web/dist");
  const minute = 60_000, hour = 60 * minute, day = 24 * hour;
  const start = Date.parse("2026-02-10T03:00:00Z");
  const at = time => new Date(time).toISOString().replace(".000Z", "Z");
  const example = answers["/v1/devices"].devices[0];
  const device = (number, changes) => ({ ...example, deviceId: "demo-" + number, number, name: "PC" + number, lastSeenAt: at(start), latestCapture: at(start - 90_000), ...changes });
  const devices = [device(1), device(2, { expiresAt: at(start + 31 * day) }), device(3, { lastSeenAt: null, latestCapture: null, expiresAt: null }),
    device(4, { revokedAt: at(start - day) })];
  const { workspaces } = answers["/v1/workspaces"];
  for (const width of [1280, 1000, 375]) await t.test(`${width}px`, async t => {
    const context = await browser.newContext({ viewport: { width, height: 800 }, locale: "ja-JP" });
    t.after(() => context.close());
    context.setDefaultTimeout(8000);
    await context.addInitScript(watch);
    const page = await context.newPage();
    const answer = (list = devices, places = workspaces) => { state.answers = { "/v1/devices": { devices: list }, "/v1/workspaces": { workspaces: places } }; };
    answer();
    await page.clock.setFixedTime(start + 1000);
    await page.goto(origin + "/?view=devices");
    const headings = page.getByRole("main").getByRole("heading", { level: 2 });
    await headings.filter({ hasText: "作業場所" }).waitFor();
    await settled(page);
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    const scrolled = await page.evaluate(() => scrollY);
    async function again(name) {
      await page.evaluate(() => { window.layout.moved = []; window.dispatchEvent(new Event("focus")); });
      await settled(page);
      assert.deepEqual([await page.evaluate(() => window.layout.moved), await page.evaluate(() => scrollY)], [[], scrolled], name);
    }
    for (const [name, later] of Object.entries({ "1分": minute, "9分": 9 * minute, "10分": 10 * minute, "59分": 59 * minute, "1時間": hour, "47時間": 47 * hour, "2日": 2 * day,
      "3日": 3 * day, "12日": 12 * day, "32日": 32 * day, "400日": 400 * day, "戻る": 1000 })) {
      await page.clock.setFixedTime(start + later);
      await again(name);
    }
    // Everything a device reports can become longer, shorter or unknown.
    for (const changes of [{ appVersion: "10.20.30-preview.20260210.1234567890.long", pending: 123_456_789 }, { lastSeenAt: null, latestCapture: null, appVersion: null, pending: null, expiresAt: null, platform: null },
      { lastSeenAt: at(start - 1000 * day), latestCapture: at(start - 1000 * day), expiresAt: at(start - day) }]) {
      answer(devices.map(row => row.revokedAt ? row : { ...row, ...changes }), workspaces.map(row => ({ ...row, latestCapture: changes.latestCapture ?? null,
        materials: row.materials && { count: 123_456, firstAt: at(start - 100 * day), latestAt: at(start) } })));
      await again(JSON.stringify(changes));
    }
    // Other rows wait until the owner asks for them.
    const other = page.getByRole("button", { name: "最新の一覧を表示" });
    assert.equal(await other.count(), 0);
    for (const [list, places] of [[[...devices, device(5)], workspaces], [devices.slice(1), workspaces], [devices.with(0, device(1, { name: "とても長い名前の端末".repeat(6) })), workspaces],
      [devices, [...workspaces, { ...workspaces[0], workspace: "新しい場所" }]], [devices, workspaces.map(row => ({ ...row, materials: null }))],
      [devices, workspaces.map(row => ({ ...row, materials: workspaces[0].materials }))], [devices, []], [devices.map(row => ({ ...row, revokedAt: at(start) })), workspaces]]) {
      answer(list, places);
      await again("other rows");
      await other.waitFor();
    }
    answer();
    await again("the same rows again");
    await other.waitFor({ state: "detached" });
    answer([...devices, device(5)]);
    await again("one more");
    await other.press("Enter");
    await page.getByText("PC5", { exact: true }).waitFor();
    await other.waitFor({ state: "detached" });
  });
});
