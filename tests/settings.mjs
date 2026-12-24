import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { readdir, readFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { chromium } from "playwright-core";
import { checkSettingsErrors, checkSettingsTabs, checkPendingSelection, checkDraftRecovery } from "./settings-refresh.mjs";
import { organization, otherOrganization, ownerFixture } from "../packages/core-server/test/owner-fixture.ts";

export async function checkSettings(t) {
  const fixture = await ownerFixture(t, [organization, otherOrganization]);
  const { env, issuer, origin, upstream } = fixture;
  const output = [];
  let address;
  let server;
  async function restart() {
    if (server) {
      const stopped = once(server, "exit");
      server.kill();
      await stopped;
    }
    server = spawn(process.execPath, ["apps/server/dist/main.js"], {
      env: { ...env, PORT: "0", NODE_EXTRA_CA_CERTS: fixture.certFile }, stdio: ["ignore", "pipe", "pipe"],
    });
    server.stderr.on("data", chunk => output.push(chunk.toString()));
    const lines = createInterface({ input: server.stdout });
    [address] = await once(lines, "line");
    lines.on("line", line => output.push(line));
    assert.match(address, /^http:\/\/127\.0\.0\.1:\d+$/);
  }
  await restart();
  t.after(() => server.kill());
  fixture.web.on("request", (req, res) => {
    const proxy = request(new URL(req.url, address), { method: req.method, headers: req.headers }, incoming => {
      res.writeHead(incoming.statusCode, incoming.headers);
      incoming.pipe(res);
    });
    proxy.on("error", () => res.writeHead(502).end());
    req.pipe(proxy);
  });

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  async function newContext(t, width) {
    await rm(env.SOLIDTIME_SELECTION_FILE, { force: true });
    const context = await browser.newContext({ viewport: { width, height: 800 }, ignoreHTTPSErrors: true });
    t.after(() => context.close());
    context.setDefaultTimeout(8000);
    await context.route("**/*", route => [origin, issuer].includes(new URL(route.request().url()).origin)
      ? route.continue() : route.abort());
    return context;
  }
  for (const width of [1280, 375]) {
    await t.test(width + "px settings, login and logout by keyboard", async t => {
      const context = await newContext(t, width);
      const page = await context.newPage();
      const urls = [];
      page.on("request", req => urls.push(req.url()));
      page.on("console", msg => output.push(msg.text()));
      await page.goto(origin);
      await page.getByRole("link", { name: "接続設定" }).press("Enter");
      const login = page.getByRole("button", { name: "ログイン", exact: true });
      await login.waitFor();
      upstream.subject = "example-other";
      await login.press("Enter");
      await page.getByText("このアカウントではログインできません。").waitFor();
      assert.equal(await page.getByRole("combobox").count(), 0);
      upstream.subject = env.OIDC_OWNER_SUBJECT;
      await login.press("Enter");
      const choices = page.getByRole("combobox", { name: "接続する組織" });
      await choices.waitFor();
      await page.keyboard.press("Tab");
      assert.ok(await choices.evaluate(el => el === document.activeElement));
      await choices.press("ArrowDown");
      assert.equal(await choices.inputValue(), organization);
      await page.keyboard.press("Tab");
      const save = page.getByRole("button", { name: "保存" });
      assert.ok(await save.evaluate(el => el === document.activeElement));
      assert.ok(await save.isEnabled());
      const [saved] = await Promise.all([
        page.waitForResponse(response => response.url() === origin + "/v1/settings" && response.request().method() === "PUT"),
        page.keyboard.press("Enter"),
      ]);
      assert.equal(saved.status(), 200, `selection request from app origin: ${saved.request().headers().origin === origin}; ` +
        `membership reads: ${upstream.reads.length}`);
      await page.getByText("接続設定を保存しました。").waitFor();
      await page.reload();
      await page.getByText("solidtime · 組織を設定済み").waitFor();
      assert.equal(await choices.inputValue(), organization);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      output.push(await page.content(), ...urls);
      await choices.press("Home");
      await save.press("Enter");
      await page.getByText("solidtime · 組織未設定").waitFor();
      await page.getByRole("button", { name: "ログアウト" }).press("Enter");
      await login.waitFor();
      assert.equal(await page.getByRole("combobox").count(), 0);
      assert.equal((await page.request.get(origin + "/v1/settings")).status(), 401);
      const count = upstream.reads.length;
      await page.goto(origin + "/?demo&view=settings");
      await page.getByRole("heading", { name: "稼働の概要" }).waitFor();
      assert.equal(await page.getByRole("button", { name: "ログイン", exact: true }).count(), 0);
      assert.equal(upstream.reads.length, count);
    });
    for (const [name, check] of [
      ["settings read failures, retry and logout", checkSettingsErrors],
      ["two-tab settings, history and out-of-order responses", checkSettingsTabs],
      ["pending membership and persisted choices", checkPendingSelection],
      ["recovering a draft within its session and saved selection", checkDraftRecovery],
    ]) {
      await t.test(width + "px " + name, async t => {
        const context = await newContext(t, width);
        await check(await context.newPage(), { ...fixture, restart });
      });
    }
  }
  const assets = "apps/web/dist/assets";
  for (const name of await readdir(assets)) output.push(await readFile(assets + "/" + name, "utf8"));
  for (const secret of [env.SOLIDTIME_TOKEN, env.OIDC_CLIENT_SECRET, "fixture-access-token"]) {
    assert.ok(output.every(text => !text.includes(secret)), "credential appeared in a public surface");
  }
}
