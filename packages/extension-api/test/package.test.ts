import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("packed extension API exposes its v1 declarations and runtime to a separate consumer", t => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), "extension-consumer-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const npm = process.env.npm_execpath;
  assert.ok(npm, "Run through npm test");
  const archive = execFileSync(process.execPath, [npm, "pack", "--workspace", "@project-management/extension-api",
    "--pack-destination", scratch, "--silent"], { cwd: root, encoding: "utf8" }).trim();
  execFileSync(process.execPath, [npm, "install", "--prefix", scratch, "--offline", "--no-save",
    "--package-lock=false", "--ignore-scripts", "--no-audit", "--no-fund", join(scratch, archive)], { cwd: scratch });
  const installed = join(scratch, "node_modules", "@project-management", "extension-api");
  assert.equal(readFileSync(join(installed, "LICENSE"), "utf8"), readFileSync(join(root, "LICENSE"), "utf8"));

  const readme = readFileSync(join(installed, "README.md"), "utf8");
  const links = Array.from(readme.matchAll(/\]\(([^)]+)\)/g), match => match[1]);
  const source = "https://github.com/kurotch-homelab/project-management-core/blob/";
  for (const path of ["apps/server/src/extension-example.ts", "apps/server/src/examples/monthly-extension.ts"]) {
    assert.ok(links.some(link => link.startsWith(source) && link.endsWith("/" + path)), path);
  }

  copyFileSync(new URL("./packed-consumer.mts.in", import.meta.url), join(scratch, "consumer.mts"));
  execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "--ignoreConfig", "--noEmit",
    "--strict", "--target", "es2023", "--module", "nodenext", "consumer.mts"], { cwd: scratch });
  execFileSync(process.execPath, ["consumer.mts"], { cwd: scratch });
});
