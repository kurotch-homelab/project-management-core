import assert from "node:assert/strict";
import test from "node:test";
import { isUnreadable, partsOf, readable, shownText, type ShownRevision } from "../reports/parts.ts";
import type { ReportTextPart } from "@project-management/core-server";

const options = [{ value: "remote", label: "リモート" }, { value: "office", label: "出社" }, { value: "", label: "未定" }];
const text = (text: string, extra: Partial<ReportTextPart> = {}): ReportTextPart => ({ kind: "text", text, label: "欄", ...extra });
const choice = (value: string) => text(value, { input: { type: "choice", options } });
const date = (value: string, limits = {}) => text(value, { input: { type: "date", ...limits } });

test("a revision is shown in its parts, or as one field with all that is saved", () => {
  const revision = { revision: 1, body: "保存した形", approvedAt: null };
  const whole = [{ kind: "text", text: "保存した形", label: "" }];
  assert.deepEqual(partsOf({ ...revision, division: { kind: "whole" } }), whole);
  assert.deepEqual(partsOf({ ...revision, division: { kind: "unreadable" } }), whole);
  assert.deepEqual(partsOf({ ...revision, division: { kind: "parts", parts: [] } }), []);
  assert.deepEqual([{ kind: "whole" }, { kind: "parts", parts: [] }, { kind: "unreadable" }].map(division => isUnreadable({ ...revision, division } as ShownRevision)), [false, false, true]);
});

test("an option is read by its name, on the screen and in a copy", () => {
  assert.deepEqual([choice("office"), choice("自宅"), choice(""), text("remote")].map(shownText), ["出社", "自宅", "未定", "remote"]);
  assert.equal(readable([text("概要の文\n"), { kind: "fixed", text: "## A", label: "案件A", section: true }, choice("remote"), { kind: "fixed", text: "###", label: "期日" }, date("2026-02-01"), text("")]),
    "概要の文\n案件A\n欄：リモート\n期日\n2026-02-01");
});
