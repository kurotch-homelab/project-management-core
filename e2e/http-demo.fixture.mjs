import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { createInterface } from "node:readline";
import { chromium } from "playwright-core";

export const width = Number(process.env.DEMO_WIDTH);
export const colorScheme = process.env.DEMO_SCHEME;
export const socket = process.env.PGHOST;

export async function contextFor(browser, t, origin) {
  const context = await browser.newContext({
    viewport: { width, height: 800 }, colorScheme, locale: "ja-JP", serviceWorkers: "block",
  });
  context.setDefaultTimeout(10_000);
  t.after(() => context.close());
  const external = [];
  await context.route("**/*", route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  t.after(() => assert.deepEqual(external, []));
  return context;
}

// Hold only the selected GET responses. Both the HTTP request and its response
// body still come from the built server and its disposable database.
async function gatedOrigin(t, upstream) {
  const gates = new Map();
  const { hostname, port } = new URL(upstream);
  const server = createServer((req, res) => {
    const gate = req.method === "GET" ? gates.get(req.url)?.shift() : undefined;
    const forwarded = httpRequest({
      hostname, port, path: req.url,
      method: req.method, headers: req.headers,
    }, async response => {
      if (gate) {
        gate.captured.resolve(response.statusCode);
        await gate.release.promise;
      }
      if (res.destroyed) { response.destroy(); return; }
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    forwarded.on("error", error => { gate?.captured.reject(error); res.destroy(error); });
    req.pipe(forwarded);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    holdRead(path) {
      const captured = Promise.withResolvers();
      const release = Promise.withResolvers();
      const queue = gates.get(path) ?? [];
      queue.push({ captured, release });
      gates.set(path, queue);
      t.after(() => release.resolve());
      return { captured: captured.promise, deliver: () => release.resolve() };
    },
  };
}

export async function startDemo(t, { projects = false } = {}) {
  assert.match(socket ?? "", /^\/tmp\/summary-demo-[A-Za-z0-9]+$/, "run with npm run test:e2e");
  const server = spawn(process.execPath, ["apps/server/dist/main.js", "--demo", socket], {
    env: { ...process.env, PORT: "0", PROJECTS_DEMO: projects ? "1" : "0" }, stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = once(server, "exit");
  t.after(async () => { server.kill(); await closed; });
  const { value: upstream } = await createInterface({ input: server.stdout })[Symbol.asyncIterator]().next();
  assert.match(upstream ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  const { origin, holdRead } = await gatedOrigin(t, upstream);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const context = await contextFor(browser, t, origin);
  return { browser, context, origin, holdRead };
}
