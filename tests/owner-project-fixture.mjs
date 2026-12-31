import assert from "node:assert/strict";
import { getRequestListener } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp } from "@project-management/core-server";
import { chromium } from "playwright-core";
import { organizationSelect } from "./controls.mjs";
import { ownerFixture, organization, otherOrganization } from "../packages/core-server/test/owner-fixture.ts";

export async function projectFixture(t, extensions, database = new URL("postgresql://summary_demo@localhost/summary_demo")) {
  const fixture = await ownerFixture(t, [organization, otherOrganization]);
  const { origin, issuer, web, env } = fixture;
  assert.ok(process.env.PGHOST?.startsWith("/"));
  database.searchParams.set("host", process.env.PGHOST);
  let app;
  function restart(withDatabase, name = database.pathname.slice(1), installed = extensions) {
    const source = new URL(database);
    source.pathname = "/" + name;
    app = createApp({ ...env, CONTRACT_DATABASE_URL: withDatabase ? source.href : undefined }, undefined, installed);
    app.get("/", serveStatic({ root: "apps/web/dist", path: "index.html" }));
    app.get("/assets/*", serveStatic({ root: "apps/web/dist" }));
  }
  restart(true);
  web.on("request", getRequestListener(request => app.fetch(request)));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  async function session(width, colorScheme = "light") {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, colorScheme, viewport: { width, height: 800 }, locale: "ja-JP" });
    context.setDefaultTimeout(8000);
    await context.route("**/*", route => [origin, issuer].includes(new URL(route.request().url()).origin)
      ? route.continue() : route.abort());
    const settings = await context.newPage();
    await settings.goto(origin + "/?view=settings");
    await settings.getByRole("button", { name: "ログイン", exact: true }).press("Enter");
    await organizationSelect(settings).waitFor();
    // API setup can include several membership reads and a database write.
    // Keep its deadline independent of the browser's interaction timeout.
    async function request(method, path, options = {}) {
      try {
        return await context.request.fetch(origin + path, { method, timeout: 20_000, ...options });
      } catch (error) {
        // Playwright request errors contain the authenticated request headers.
        const reason = error.name === "TimeoutError" ? "timed out" : "failed";
        throw new Error(method + " " + new URL(path, origin).pathname + " " + reason);
      }
    }
    const put = (path, data, headers = {}) => request("PUT", path, { data, headers: { Origin: origin, ...headers } });
    const select = async organizationId => assert.equal((await put("/v1/settings", { organizationId })).status(), 200);
    const get = path => request("GET", path);
    return { context, settings, select, put, get };
  }
  return { ...fixture, session, restart, database };
}
