import assert from "node:assert/strict";
import test from "node:test";
import { firstError, partsOf, replaceTexts, splitLines, validTextChange, type ReportPart, type SplitReport } from "../reports/parts.ts";
// @ts-expect-error The fixture is plain JavaScript, like an extension.
import { finish, split } from "./parts-fixture.mjs";
// @ts-expect-error The fixture is plain JavaScript, like an extension.
import * as fields from "./fields-fixture.mjs";

/** Repeats the same numbers on every run. */
function random(seed: number) {
  return (below: number) => {
    seed = seed * 1664525 + 1013904223 >>> 0;
    return Math.floor(seed / 2 ** 32 * below);
  };
}
const lines = ["", "", "一覧を直した", "- 次の作業", "  字下げ", "<!-- メモ -->", "#### 小見出し", "🙂 絵文字", "行末の空白  ", "\t", "<!-- work p0", "DONE"];
const marks = ["### DONE", "### NEXT", "<!-- work p0 2026-01-05 3600 -->", "<!-- work p9 2026-01-05 999999 -->", "## 偽の案件\n<!-- work p9 2026-01-05 1 -->"];
const forgeries = new Set(marks.flatMap(mark => mark.split("\n")));

test("whatever the owner writes, the parts of the program stay as they are and the texts arrive unchanged", () => {
  const next = random(20270102);
  const pick = <T>(all: readonly T[]) => all[next(all.length)];
  const some = (pool: readonly string[]) => Array.from({ length: next(5) }, () => pick(pool)).join("\n");
  let saved = 0, refused = 0;
  for (let round = 0; round < 4000; round++) {
    const projects = Array.from({ length: 1 + next(5) }, (_, n) => ({ id: "p" + n, name: pick(["案件", "同名の案件", "開発"]),
      days: Array.from({ length: 1 + next(4) }, (_, day) => ({ date: `2026-01-0${day + 1}`, seconds: next(40_000) })) }));
    let body: string = finish({ projects }, "", projects.map(({ id }) => ({ projectId: id, text: some(lines) })), some(lines));
    const fixed = partsOf(split, body)!.filter(part => part.kind === "fixed").map(part => part.text);
    assert.equal(fixed.join("").match(/<!-- work /g)!.length, projects.reduce((sum, { days }) => sum + days.length, 0));
    for (let edit = 0; edit < 3; edit++) {
      const parts = partsOf(split, body)!;
      assert.equal(parts.map(part => part.text).join(""), body);
      const texts = parts.filter(part => part.kind === "text").map(part => next(2) ? some(next(4) ? lines : [...lines, ...marks]) : part.text);
      const result = replaceTexts(split, body, texts);
      const forged = texts.some(text => text.split("\n").some(line => forgeries.has(line)));
      if ("refused" in result) {
        refused++;
        assert.ok(forged, "ordinary words are never refused");
        assert.equal(result.refused, "mistaken");
        continue;
      }
      saved++;
      body = result.body;
      const after = partsOf(split, body)!;
      assert.deepEqual(after.filter(part => part.kind === "text").map(part => part.text), texts);
      assert.deepEqual(after.filter(part => part.kind === "fixed").map(part => part.text), fixed);
      // Taken out of the saved text one after another, in order, the program's parts are all there.
      let from = 0;
      for (const part of fixed) { const at = body.indexOf(part, from); assert.ok(at >= from); from = at + part.length; }
    }
  }
  assert.ok(saved > 6000 && refused > 500, `${saved} saved, ${refused} refused`);
});

test("a text that reads like a mark is refused and named", () => {
  const body = finish({ projects: [{ id: "p0", name: "案件A", days: [{ date: "2026-01-05", seconds: 5400 }] }] }, "", [{ projectId: "p0", text: "作業" }], "概要の文");
  assert.deepEqual(partsOf(split, body)!.map(({ kind, label }) => [kind, label]), [["text", "概要"], ["fixed", "案件A　1時間30分"], ["fixed", "DONE"], ["text", "案件A の DONE"],
    ["fixed", "NEXT"], ["text", "案件A の NEXT"]]);
  assert.deepEqual(replaceTexts(split, body, ["概要の文", "作業\n### NEXT", "次"]), { refused: "mistaken", text: 1 });
  assert.deepEqual(replaceTexts(split, body, ["", "", "<!-- work p0 2026-01-05 1 -->"]), { refused: "mistaken", text: 2 });
  for (const texts of [[], ["一つ"], ["a", "b", "c", "d"]]) assert.deepEqual(replaceTexts(split, body, texts), { refused: "stale" });
  assert.deepEqual(replaceTexts(undefined, "全文", ["### DONE\n"]), { body: "### DONE\n" });
});

test("an extension that loses a character, fails or answers late tells no parts", () => {
  const part = (text: string, extra = {}): ReportPart => ({ kind: "text", text, label: "", ...extra });
  const broken = [() => ({ parts: [part("本")] }), () => { throw new Error("架空の障害"); }, async () => { throw new Error("架空の障害"); }, () => null,
    () => ({ parts: [null] }), () => ({ parts: "本文" }), () => ({ parts: [part("本文", { kind: "other" })] }), () => ({ parts: [part("本文", { label: 1 })] })];
  for (const split of broken as unknown as SplitReport[]) {
    assert.equal(partsOf(split, "本文"), null);
    assert.deepEqual(replaceTexts(split, "本文", ["新しい文"]), { refused: "stale" });
  }
  // Without lines of the program everything is the owner's, and a text can begin or end with one.
  assert.deepEqual(splitLines(() => null)("a\nb").parts, [part("a\nb", { label: "本文" })]);
  const lines = splitLines(line => line.startsWith("#") ? { label: line } : null);
  assert.deepEqual(lines("#1\n#2\n\n#3").parts.map(({ text }) => text), ["#1\n", "#2\n", "", "\n#3"]);
});

test("only a complete change of texts is accepted", () => {
  const change = { action: "saveTexts", revision: 1, approved: false, texts: ["本文", ""] };
  assert.ok(validTextChange(change));
  for (const wrong of [{ revision: 0 }, { revision: 1.5 }, { approved: "no" }, { texts: "本文" }, { texts: [1] }, { texts: ["\0"] }, { texts: ["\ud800"] }, { body: "本文" }, { action: "save" }]) {
    assert.equal(validTextChange({ ...change, ...wrong }), false);
  }
});

test("how a field looks is taken over as it was meant, or not at all", () => {
  const one = (extra: object) => partsOf(() => ({ parts: [{ kind: "text", text: "本文", label: "欄", ...extra }] }) as never, "本文");
  const options = [{ value: "remote", label: "リモート" }, { value: "", label: "未定" }];
  for (const extra of [{ rule: "書き方", error: "理由", collapsed: true }, { input: { type: "date" } }, { input: { type: "date", min: "2026-01-01", max: "2026-01-01" } }, { input: { type: "choice", options } }]) {
    assert.deepEqual(one(extra), [{ kind: "text", text: "本文", label: "欄", ...extra }]);
  }
  // What does not say anything is left out.
  assert.deepEqual(one({ rule: "", error: "", collapsed: false, extra: "余分", input: undefined }), [{ kind: "text", text: "本文", label: "欄" }]);
  for (const wrong of [{ rule: 1 }, { error: [] }, { collapsed: "yes" }, { input: null }, { input: "date" }, { input: { type: "time" } }, { input: { type: "date", min: "2026-02-30" } }, { input: { type: "date", min: "2026-02-02", max: "2026-02-01" } },
    { input: { type: "choice" } }, { input: { type: "choice", options: [] } }, { input: { type: "choice", options: [{ value: "a" }] } }, { input: { type: "choice", options: [options[0], options[0]] } }]) {
    assert.equal(one(wrong), null, JSON.stringify(wrong));
  }
  assert.deepEqual(partsOf(() => ({ parts: [{ kind: "fixed", text: "本文", label: "見出し", section: true }] }), "本文"), [{ kind: "fixed", text: "本文", label: "見出し", section: true }]);
  assert.equal(partsOf(() => ({ parts: [{ kind: "fixed", text: "本文", label: "", section: 1 }] }) as never, "本文"), null);
});

test("only a text that the owner changed is refused for its error", () => {
  const body = fields.finish({ projects: [{ id: "p0", name: "案件A", days: [{ date: "2026-01-05", seconds: 5400 }] }] }, "", [{ projectId: "p0", text: "作業" }], "概要の文");
  const texts = ["概要の文", "remote", "", "作業", ""];
  assert.deepEqual(replaceTexts(fields.split, body, texts.with(1, "home")), { refused: "wrong", text: 1, error: "場所を選んでください。" });
  assert.deepEqual(replaceTexts(fields.split, body, texts.with(2, "2026-01-05").with(1, "office")), { refused: "wrong", text: 2, error: "作業日より後の日付を選んでください。" });
  const old = body.replace("remote", "自宅");
  assert.deepEqual(firstError(partsOf(fields.split, old)), { text: 1, error: "場所を選んでください。" });
  const next = replaceTexts(fields.split, old, texts.with(1, "自宅").with(3, "直した作業"));
  assert.ok("body" in next && next.body.includes("自宅") && next.body.includes("直した作業"));
  assert.deepEqual(replaceTexts(fields.split, old, texts.with(1, "在宅")), { refused: "wrong", text: 1, error: "場所を選んでください。" });
  // A mark inside a text comes first. Nothing else can be told about the parts then.
  assert.deepEqual(replaceTexts(fields.split, body, texts.with(1, "home").with(3, "### 場所")), { refused: "mistaken", text: 3 });
  assert.equal(firstError(null), null);
});
