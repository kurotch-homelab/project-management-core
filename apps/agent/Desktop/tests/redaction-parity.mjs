import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { redact } from "../../../../packages/core-server/reports/redact.ts";

// Supply the DesktopChecks apphost, or dotnet followed by the DesktopChecks assembly.
let seed = 84731;
function pick(values) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return values[Math.floor(seed / 4294967296 * values.length)];
}
const inputs = [], expected = [];
for (let n = 0; n < 4096; n++) {
  const method = pick(["GET", "Patch", "POST", "delete", "HEAD", "OPTIONS", "CHECK"]);
  const root = pick(["home", "Users", "etc", "var"]);
  const secretKey = "example.".repeat(pick([0, 1, 8, 30])) + pick(["SMTP_PASS", "password", "secret", "access_key"]);
  const secret = "sample-" + n;
  const gap = pick([" ", "\t", "\u00a0", "\u3000"]);
  const prefix = pick(["", "作成/更新/削除/一覧 ", "https://example.test/path,"]);
  const suffix = pick(["", " /v1/reports/a", " tokenCount=1200"]);
  inputs.push(prefix + method + " /" + root + "/example/" + n + gap + secretKey + "=" + secret + suffix);
  expected.push(prefix + method + " 作業場所" + gap + secretKey + "=[伏せ字]" + suffix);
}
const [app, ...args] = process.argv.slice(2);
const run = spawnSync(app, [...args, "--redact-fixtures"], { input: JSON.stringify(inputs), encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
assert.equal(run.status, 0, run.stderr || String(run.error));
const device = JSON.parse(run.stdout);
assert.equal(device.length, inputs.length);
for (const [i, input] of inputs.entries()) {
  assert.equal(redact(input, "作業場所"), expected[i], input);
  assert.equal(device[i], expected[i], input);
}
console.log(inputs.length + " synthetic texts matched both implementations and expected results.");
