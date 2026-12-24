import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { createInterface } from "node:readline";

// Exercise the normal built entry point behind the fixture's loopback HTTPS origin.
export async function serveOwner(t, fixture, { database, nodeArgs = [] } = {}) {
  const { env } = fixture;
  const output = [];
  let address;
  let server;
  async function restart() {
    if (server) {
      const stopped = once(server, "exit");
      server.kill();
      await stopped;
    }
    server = spawn(process.execPath, [...nodeArgs, "apps/server/dist/main.js"], {
      env: { ...env, ...(database ? { CONTRACT_DATABASE_URL: database } : {}), PORT: "0", NODE_EXTRA_CA_CERTS: fixture.certFile }, stdio: ["ignore", "pipe", "pipe"],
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

  return { output, restart };
}
