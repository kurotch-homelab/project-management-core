import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { serveOwner } from "./owner-server.mjs";

test("owner startup failures are bounded, redact child output and reap the child", { timeout: 12_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "startup-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = join(dir, "pid");
  const fixture = { web: new EventEmitter(), env: { PID_FILE: pidFile, MARKER: "synthetic-private-marker" } };
  const setup = 'require("node:fs").writeFileSync(process.env.PID_FILE, String(process.pid)); console.error(process.env.MARKER); ';
  for (const [name, script, diagnostic] of [
    ["early exit", "process.exit(1)", "Owner server exited before startup"],
    ["invalid address", "console.log(process.env.MARKER); setInterval(() => {}, 1000)", "Owner server returned an invalid startup address"],
    ["no address", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)", "Owner server startup timed out"],
  ]) {
    await t.test(name, async t => {
      await assert.rejects(serveOwner(t, fixture, {
        nodeArgs: ["-e", setup + script], startupTimeout: 1000,
      }), { message: diagnostic });
      const pid = Number(await readFile(pidFile, "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      assert.equal(fixture.web.listenerCount("request"), 0);
    });
  }
  await t.test("spawn error", async t => {
    await assert.rejects(serveOwner(t, fixture, { executable: join(dir, fixture.env.MARKER) }),
      { message: "Owner server could not start" });
    await assert.rejects(serveOwner(t, fixture, { executable: fixture.env.MARKER + "\0" }),
      { message: "Owner server could not start" });
    assert.equal(fixture.web.listenerCount("request"), 0);
  });
});
