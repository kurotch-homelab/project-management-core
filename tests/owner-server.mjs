import { spawn } from "node:child_process";
import { request } from "node:http";
import { createInterface } from "node:readline";

function startupAddress(child, output, timeoutMs) {
  const lines = createInterface({ input: child.stdout });
  const probe = new AbortController();
  return new Promise((resolve, reject) => {
    function finish() {
      probe.abort();
      clearTimeout(timer);
      lines.off("line", firstLine);
      child.off("exit", exited);
      child.off("error", failed);
    }
    function exited() { finish(); reject(new Error("Owner server exited before startup")); }
    function failed() { finish(); reject(new Error("Owner server could not start")); }
    async function firstLine(line) {
      const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(line);
      if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) {
        finish();
        reject(new Error("Owner server returned an invalid startup address"));
        return;
      }
      lines.on("line", message => output.push(message));
      try {
        const response = await fetch(line + "/api/health", { redirect: "error", signal: probe.signal });
        if (response.status === 200 && await response.text() === "ok") {
          finish();
          resolve(line);
          return;
        }
      } catch {
        if (probe.signal.aborted) return;
      }
      finish();
      reject(new Error("Owner server health check failed"));
    }
    const timer = setTimeout(() => {
      finish();
      reject(new Error("Owner server startup timed out"));
    }, timeoutMs);
    child.once("exit", exited);
    child.once("error", failed);
    lines.once("line", firstLine);
  });
}

// Exercise the normal built entry point behind the fixture's loopback HTTPS origin.
export async function serveOwner(t, fixture, { database, nodeArgs = [], entry = "apps/server/dist/main.js", executable = process.execPath, startupTimeout = 10_000 } = {}) {
  const { env } = fixture;
  const output = [];
  let address;
  let stop;
  async function restart() {
    await stop?.();
    address = undefined;
    let child;
    try {
      child = spawn(executable, [...nodeArgs, entry], {
        env: { ...env, ...(database ? { CONTRACT_DATABASE_URL: database } : {}), PORT: "0", NODE_EXTRA_CA_CERTS: fixture.certFile },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      throw new Error("Owner server could not start");
    }
    const closed = new Promise(resolve => child.once("close", resolve));
    stop = async () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    };
    child.stderr.on("data", chunk => output.push(chunk.toString()));
    try {
      address = await startupAddress(child, output, startupTimeout);
    } catch (error) {
      await stop();
      throw error;
    }
  }
  t.after(() => stop?.());
  await restart();
  fixture.web.on("request", (req, res) => {
    if (!address) { res.writeHead(503).end(); return; }
    const proxy = request(new URL(req.url, address), { method: req.method, headers: req.headers }, incoming => {
      res.writeHead(incoming.statusCode, incoming.headers);
      incoming.pipe(res);
    });
    proxy.on("error", () => res.writeHead(502).end());
    req.pipe(proxy);
  });

  return { output, restart };
}
