import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { redact, reportMaterial } from "../../../../packages/core-server/reports/redact.ts";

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

for (const name of ["password", "api_key", "tokens", "AccountKey"]) {
  for (const value of ["exampleSecret", "123456:exampleSecret", "exampleValue=", "exampleValue=="]) {
    for (const [start,end] of [["[",""], ['"',""], ["'",""], ['["','", "another"]'], ["method('","')"], ["Optional[str] = '","'"], ["string | null = '","'"], ["!!binary ",""]]) {
      for (const note of ["例 ", "value: ", "", "作業内容\n"]) {
        const typed = start.includes(" = ");
        const left = note+name+": ";
        example(left+start+value+end,left+(typed ? start.slice(0,-1) : "")+"[伏せ字]");
      }
    }
  }
}
for (const text of ["1234567890abcdef1234567890abcdef", "00112233-4455-4677-8899-aabbccddeeff",
                    "aB8/cD3+Ef9/gH4+Ij7/kL2+Mn5/opQRs/tuVx=="]) {
  example("対象 "+text+" を処理","対象 [伏せ字] を処理");
}
example("説明 password: |\n  sample secret\n確認完了","説明 password: [伏せ字]\n確認完了");
example("説明 token=Bearer sample-secret", "説明 token=[伏せ字]");
example("abcdefgh1234\n-----END PRIVATE KEY-----","[伏せ字]");
example("確認 パスワードは未知の値","確認 パスワードは[伏せ字]");
const [app, ...args] = process.argv.slice(2);
function runDevice(mode, data) {
  const run = spawnSync(app, [...args.filter(a=>a!=="--bench"), mode], { input: JSON.stringify(data), encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  return JSON.parse(run.stdout);
}
const device = runDevice("--redact-fixtures", [...inputs, ...expected]);
assert.equal(device.length, inputs.length * 2);
for (const [i, input] of inputs.entries()) {
  assert.equal(redact(input, "作業場所"), expected[i], input);
  assert.equal(device[i], expected[i], input);
  assert.equal(redact(expected[i], "作業場所"), expected[i], input);
  assert.equal(device[inputs.length + i], expected[i], input);
}
console.log(inputs.length + " synthetic texts matched both implementations and expected results.");

// These independently labelled examples include historical failures and ambiguous prose.
const reviewed = JSON.parse(readFileSync(new URL("./material-language.json", import.meta.url), "utf8"));
const reviewedDevice = runDevice("--redact-fixtures", reviewed.map(([, input]) => input));
for (const [i, [policy, input]] of reviewed.entries()) {
  const server = redact(input, "作業場所");
  assert.equal(reviewedDevice[i], server, input);
  if (policy === "keep") assert.equal(server, input, input);
  else {
    assert.doesNotMatch(server, /SYNTH|1SYN/, input);
    assert.notEqual(server, input, input);
  }
}

const omitted = n => "（コード・ログ " + n + " 行を省略）";
const materials = [
  ["コードを確認。\nfunction sample() {\n  return value;\n}\n検証済み。","コードを確認。\n"+omitted(3)+"\n検証済み。"],
  ["設定を確認。\nsettings:\n  enabled: true\n  name: example\n反映しました。","設定を確認。\n"+omitted(3)+"\n反映しました。"],
  ["保護済み。\n（コード・ログ 2 行を省略）\n完了。","保護済み。\n（コード・ログ 2 行を省略）\n完了。"],
  ["依頼です。\n```js\nconst x = 1;\n```\n対処しました。", "依頼です。\n"+omitted(3)+"\n対処しました。"],
  ["差分です。\ndiff --git a b\n--- a\n+++ b\n@@ old\n-old\n+new\n完了しました。", "差分です。\n"+omitted(6)+"\n完了しました。"],
  ["確認しました。\nINFO sample event\nDEBUG another event\n次へ進みます。","確認しました。\n"+omitted(2)+"\n次へ進みます。"],
  ["項目を確認。\nalpha\nbeta\ngamma\n確認完了。","項目を確認。\n"+omitted(3)+"\n確認完了。"],
  ["設定を確認。\npassword=sample\napi_key=another\n再起動しました。","設定を確認。\n"+omitted(2)+"\n再起動しました。"],
  ["作業報告です。\n要点を確認しました。","作業報告です。\n要点を確認しました。"],
  ["要点は `API_KEY=sample` の更新です。","要点は `API_KEY=[伏せ字]` の更新です。"],
];
const checkedMaterials = runDevice("--material-fixtures", materials.map(([input]) => input));
for (const [i, [input, result]] of materials.entries()) {
  assert.equal(checkedMaterials[i], result, input);
  assert.equal(reportMaterial(input, "作業場所"), result, input);
  assert.equal(reportMaterial(result, "作業場所"), result, input);
}
console.log(reviewed.length + " reviewed examples and " + materials.length + " material selections passed.");

if (process.argv.includes("--bench")) {
  const samples = [];
  for (const size of [300000, 3000000]) {
    for (const block of ["依頼と実施事項を確認して報告しました。\n", "AbCd0123456789+/".repeat(4)+"\n", "curl "]) {
      samples.push(block.repeat(Math.ceil(size/block.length)).slice(0,size));
    }
  }
  const elapsed = runDevice("--material-times", samples);
  for (const [i, sample] of samples.entries()) {
    const start = performance.now();
    const result = reportMaterial(sample,"作業場所");
    assert.ok(result.length);
    console.log(sample.length+" UTF-16 units, "+["prose","encoded list","command paste"][i%3]+": desktop "+elapsed[i]+" ms, server "+Math.round(performance.now()-start)+" ms");
  }
}
