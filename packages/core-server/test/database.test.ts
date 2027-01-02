import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { createPool } from "../database/index.ts";

test("connections are made in one place only", async () => {
  const root = new URL("../../../", import.meta.url);
  const skipped = new Set(["node_modules", "dist", "bin", "obj"]);
  const files: string[] = [];
  async function walk(path: string) {
    for (const entry of await readdir(new URL(path, root), { withFileTypes: true })) {
      if (entry.isDirectory()) { if (!skipped.has(entry.name)) await walk(path + entry.name + "/"); }
      else if (/\.(?:[cm]?[jt]s|tsx)$/.test(entry.name)) files.push(path + entry.name);
    }
  }
  for (const directory of ["apps/", "packages/", "tests/", "e2e/", "sdk/"]) await walk(directory);
  assert.ok(files.includes("packages/core-server/database/index.ts"));
  const driver = /^import\s+(?!type\b)[^;]*?["']pg(?:-pool)?["']|(?:import|require)\(\s*["']pg(?:-pool)?["']/m;
  for (const file of files) {
    if (file.startsWith("packages/core-server/database/") && !file.includes(".test.")) continue;
    const text = await readFile(new URL(file, root), "utf8");
    assert.ok(!driver.test(text), `${file} uses createPool from core-server/database`);
    if (!/(?:\.test\.|\/tests?\/|^tests\/|^e2e\/|-cases\.)/.test(file)) assert.ok(!/\b(?:pool|db)\.connect\(/.test(text), `${file} uses transaction from core-server/database`);
  }
});

test("a lost connection is told in one line without its message", () => {
  const lines: string[] = [];
  const pool = createPool({}, line => lines.push(line));
  for (const code of ["57P01", "ECONNRESET", undefined, "架空の秘密", { secret: "架空の秘密" }]) {
    const client = new EventEmitter();
    pool.emit("connect", client as never);
    client.emit("error", Object.assign(new Error("架空の秘密 SELECT"), { code }));
    client.emit("error", new Error("again"));
    pool.emit("error", new Error("架空の秘密"), client as never);
  }
  assert.deepEqual(lines, ["57P01", "ECONNRESET", "closed", "closed", "closed"].map(code => `database connection lost (${code})`));
});
