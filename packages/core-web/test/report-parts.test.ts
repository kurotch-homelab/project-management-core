import assert from "node:assert/strict";
import test from "node:test";
import { firstError, firstMisfit, misfit, readable, shownText } from "../reports/parts.ts";
import type { ReportPart, ReportTextPart } from "@project-management/core-server";

const options = [{ value: "remote", label: "リモート" }, { value: "office", label: "出社" }, { value: "", label: "未定" }];
const text = (text: string, extra: Partial<ReportTextPart> = {}): ReportTextPart => ({ kind: "text", text, label: "欄", ...extra });
const choice = (value: string) => text(value, { input: { type: "choice", options } });
const date = (value: string, limits = {}) => text(value, { input: { type: "date", ...limits } });

test("a text suits its field, is empty, or the reason names what would suit", () => {
  for (const part of [text("何でも"), choice("remote"), choice(""), date(""), date("2026-02-28"), date("2024-02-29"), date("2026-02-01", { min: "2026-02-01", max: "2026-02-01" })]) assert.equal(misfit(part), null);
  assert.equal(misfit(choice("自宅")), "「自宅」は選べる値ではありません。次のどれかに書き換えてください：remote（リモート）、office（出社）");
  for (const wrong of ["2026-02-30", "2026-2-1", "2026-02", "2月1日", "2026-02-01\n"]) assert.equal(misfit(date(wrong)), "日付は 2026-01-31 の形で入力してください。", wrong);
  assert.equal(misfit(date("2026-01-31", { min: "2026-02-01" })), "2026-02-01 以降の日付にしてください。");
  assert.equal(misfit(date("2026-03-01", { min: "2026-02-01", max: "2026-02-28" })), "2026-02-01 以降、2026-02-28 までの日付にしてください。");
});

test("what was saved before may stay, what the owner changes has to suit", () => {
  const saved: ReportPart[] = [{ kind: "fixed", text: "## 案件", label: "案件" }, choice("自宅"), date("")];
  assert.equal(firstMisfit(saved.with(2, date("2026-02-01")), saved), null);
  assert.equal(firstMisfit(saved.with(2, date("2026-02")), saved)?.index, 2);
  assert.equal(firstMisfit(saved.with(1, choice("在宅")), saved)?.index, 1);
  assert.equal(firstError(saved), null);
  assert.deepEqual(firstError([...saved, text("", { error: "理由" })]), { index: 3, text: "理由" });
});

test("an option is read by its name, on the screen and in a copy", () => {
  assert.deepEqual([choice("office"), choice("自宅"), choice(""), text("remote")].map(shownText), ["出社", "自宅", "未定", "remote"]);
  assert.equal(readable([text("概要の文\n"), { kind: "fixed", text: "## A", label: "案件A", section: true }, choice("remote"), { kind: "fixed", text: "###", label: "期日" }, date("2026-02-01"), text("")]),
    "概要の文\n案件A\n欄：リモート\n期日\n2026-02-01");
});
