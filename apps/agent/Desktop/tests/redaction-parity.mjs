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
// Enumerate the cross product so every assignment form sees every padding length.
function example(input, result = input) {
  inputs.push(input);
  expected.push(result);
}
const formats = [
  ["", ": ", "", ""], ["", "=", "", ""], ["", ": ", "'", "'"],
  ['"', '": ', '"', '"'], ["", " := ", '"', '"'], ["", " == ", "'", "'"],
  ["const ", ": string = ", '"', '"'], ["", "：", "", ""],
];
const contexts = [["", ""], ["data:\n  ", " # memo"], ["例\n", "\n次の行"], ["例 ", " を設定"]];
for (const name of ["password", "token", "api_key", "AccountKey", "client_secret", "API_TOKENS", "SMTP_PASS", "access_token"]) {
  for (const [prefix, operator, open, close] of formats) {
    for (const [before, after] of contexts) {
      for (const plain of ["sample", "sample1", "sample12", "sample-secret", "123example", "123/abc", "123.example", "123+abc"]) {
        for (const value of [plain, Buffer.from(plain).toString("base64")]) {
          const left = before + prefix + name + operator;
          example(left + open + value + close + after, left + "[伏せ字]" + after);
        }
      }
    }
  }
}
for (const name of ["max_tokens", "tokens", "tokenCount", "max_output_tokens"]) {
  for (const operator of ["=", ": ", " := "]) {
    for (const count of [0, 1, 64, 4096, 12000]) {
      for (const suffix of ["", "に変更", "件", "。次に", " # memo"]) example(name + operator + count + suffix);
    }
  }
}
for (const text of ["パスワードの入力欄を確認", "token の上限を調整", "password is required", "Bearer authentication", "作成/更新/削除/一覧"]) {
  for (const [before, after] of contexts) example(before + text + after);
}

const [app, ...args] = process.argv.slice(2);
const run = spawnSync(app, [...args, "--redact-fixtures"], { input: JSON.stringify([...inputs, ...expected]), encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
assert.equal(run.status, 0, run.stderr || String(run.error));
const device = JSON.parse(run.stdout);
assert.equal(device.length, inputs.length * 2);
for (const [i, input] of inputs.entries()) {
  assert.equal(redact(input, "作業場所"), expected[i], input);
  assert.equal(device[i], expected[i], input);
  assert.equal(redact(expected[i], "作業場所"), expected[i], input);
  assert.equal(device[inputs.length + i], expected[i], input);
}
console.log(inputs.length + " synthetic texts matched both implementations and expected results.");
