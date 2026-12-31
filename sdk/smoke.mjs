import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { chromium } from "playwright-core";
import { ownerFixture } from "../packages/core-server/test/owner-fixture.ts";
import { ownerHttp } from "../packages/core-server/test/owner-http.mjs";
import { serveOwner } from "../tests/owner-server.mjs";

// Resolve the product modules in the installed consumer, independently of the test driver.
const consumer = process.cwd();
const installed = createRequire(join(consumer, "package.json"));
const metadata = JSON.parse(readFileSync("sdk.json", "utf8"));

test("installed SDK builds and serves the ordinary home with zero extensions", { timeout: 60_000 }, async t => {
  for (const entry of ["core-web", "core-server", "domain/time", "extension-api"]) {
    assert.ok(realpathSync(installed.resolve("@project-management/" + entry)).startsWith(consumer + "/node_modules/"));
  }
  const { EXTENSION_API_VERSION } = installed("@project-management/extension-api");
  assert.equal(EXTENSION_API_VERSION, metadata.extensionApiVersion);
  assert.equal(metadata.revision, process.env.SDK_REVISION);
  assert.equal(metadata.version, installed("./package.json").version);
  const server = spawn(process.execPath, ["apps/server/dist/main.js"], {
    cwd: consumer, env: { PORT: "0" }, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => server.kill());
  const { value: origin } = await createInterface({ input: server.stdout })[Symbol.asyncIterator]().next();
  assert.match(origin ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  const health = await fetch(origin + "/api/health");
  assert.equal(health.status, 200);
  assert.equal(await health.text(), "ok");
  for (const [path, method, status] of [
    ["/v1/settings/mail", "GET", 401],
    ["/v1/extensions", "GET", 401], ["/v1/settings", "GET", 401], ["/missing", "GET", 404],
    ["/v1/mcp-settings", "GET", 401], ["/mcp", "POST", 401],
    ["/v1/reports/sample/sample/2030-01", "POST", 401], ["/api/health", "POST", 404], ["/demo", "GET", 404],
  ]) assert.equal((await fetch(origin + path, { method })).status, status, method + " " + path);

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  for (const [width, colorScheme] of [[1280, "light"], [375, "dark"]]) {
    await t.test(`home, styles and keyboard recovery at ${width}px`, async t => {
      const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme });
      t.after(() => context.close());
      context.setDefaultTimeout(8000);
      const external = [];
      await context.route("**/*", route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        external.push(route.request().url());
        return route.abort();
      });
      const page = await context.newPage();
      await page.goto(origin);
      await page.getByText("稼働時間を表示するには、本人確認のためログインしてください。").waitFor();
      const table = page.getByRole("table", { name: "サービスの状態" });
      const row = table.getByRole("row", { name: /本体 API/ });
      await row.getByText("稼働中").waitFor();
      assert.equal(await table.getByRole("row").count(), 2);
      assert.equal(await page.getByRole("heading", { name: /デモ/ }).count(), 0);
      assert.ok(await page.evaluate(() => [...document.styleSheets].some(sheet => sheet.href && sheet.cssRules.length)
        && document.documentElement.scrollWidth <= innerWidth));
      const button = page.getByRole("button", { name: "再確認" });
      await page.route(origin + "/api/health", route => route.fulfill({ status: 503 }), { times: 1 });
      await button.focus();
      await page.keyboard.press("Enter");
      await row.getByText("取得できません").waitFor();
      await button.press("Enter");
      await row.getByText("稼働中").waitFor();
      assert.deepEqual(external, []);
    });
  }
});

test("signed-in SDK consumer sees an empty extension directory", { timeout: 30_000 }, async t => {
  const fixture = await ownerFixture(t);
  await serveOwner(t, fixture);
  const owner = ownerHttp(fixture.origin);
  await owner.login();
  assert.equal((await owner.request("/v1/settings/mail")).status, 503);
  const directory = await owner.request("/v1/extensions");
  assert.equal(directory.status, 200);
  assert.deepEqual(await directory.json(), { clients: [], clientId: null, extensions: [], history: [] });
  assert.equal((await owner.request("/v1/extensions?clientId=sample")).status, 404);
  assert.equal((await owner.request("/v1/reports/sample/sample/2030-01")).status, 404);
});

test("installed SDK accepts two provider-assigned sessions before connecting any services", { timeout: 30_000 }, async t => {
  const fixture = await ownerFixture(t);
  const workload = await fixture.workloadCredentials();
  const { APP_ORIGIN, OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_ASSERTION_FILE } = workload.env;
  const env = { APP_ORIGIN, OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_ASSERTION_FILE, OIDC_ACCESS_MODE: "provider-assigned" };
  const token = await workload.issue("sample-assignment");
  await writeFile(workload.path, token);
  const { output, restart } = await serveOwner(t, { ...fixture, env });
  const { upstream, origin } = fixture;
  const first = ownerHttp(origin);
  const second = ownerHttp(origin);
  const paths = ["/v1/settings", "/v1/extensions"];
  for (const path of paths) assert.equal((await first.request(path)).status, 401);
  const tags = new Set();
  const subjects = ["sample-first", "sample-second"];
  for (const [index, browser] of [first, second].entries()) {
    upstream.subject = subjects[index];
    await browser.login();
    const settings = await browser.request(paths[0]);
    assert.equal(settings.status, 200);
    assert.deepEqual(await settings.json(), { organizations: [], organizationId: null });
    assert.ok(settings.headers.get("etag"));
    tags.add(settings.headers.get("etag"));
    const directory = await browser.request(paths[1]);
    assert.equal(directory.status, 200);
    assert.deepEqual(await directory.json(), { clients: [], clientId: null, extensions: [], history: [] });
    for (const subject of subjects) assert.ok(!JSON.stringify([...settings.headers, ...directory.headers]).includes(subject));
  }
  assert.equal(tags.size, 2);
  assert.deepEqual(workload.received, ["sample-assignment", "sample-assignment"]);
  upstream.denyAssignment = true;
  const unassigned = ownerHttp(origin);
  await unassigned.login();
  for (const path of paths) assert.equal((await unassigned.request(path)).status, 401);
  assert.equal(upstream.tokenRequests, 2);
  assert.equal((await first.request("/auth/logout", "POST")).status, 204);
  for (const path of paths) {
    assert.equal((await first.request(path)).status, 401);
    assert.equal((await second.request(path)).status, 200);
  }
  await restart();
  for (const path of paths) assert.equal((await second.request(path)).status, 401);
  for (const secret of [...subjects, token]) assert.ok(!output.join("\n").includes(secret));
});

test("installed SDK authenticates code exchanges with a rotating workload assertion", { timeout: 30_000 }, async t => {
  const fixture = await ownerFixture(t);
  const { env, path, issue, received } = await fixture.workloadCredentials();
  const { output } = await serveOwner(t, { ...fixture, env });
  const owner = ownerHttp(fixture.origin);
  for (const id of ["initial", "replacement"]) {
    const token = await issue(id);
    await writeFile(path, token);
    await owner.login();
    assert.equal((await owner.request("/v1/settings")).status, 200);
    assert.ok(!output.join("\n").includes(token));
  }
  assert.deepEqual(received, ["initial", "replacement"]);
});
