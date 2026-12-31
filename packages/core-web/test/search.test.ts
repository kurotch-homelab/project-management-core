import assert from "node:assert/strict";
import test from "node:test";
import { resolveRoute } from "../shell/routes.ts";
import { find, searchable, type Directory } from "../shell/search.ts";

const site = (hiddenPages: string[] = []) => resolveRoute("http://localhost/", null,
  { pages: [], connections: [], banners: [], hiddenPages, demo: false }).site;
const project = (id: string, name: string, clientId: string | null | undefined, archived = false): Directory["projects"][number] => ({
  id, name, archived, observedClientId: null, defaultBillable: true, version: 0,
  periods: clientId === undefined ? [] : [{ from: "2025-01-01", untilExclusive: null, clientId }],
});
const directory: Directory = {
  localDate: "2025-12-24", clients: [{ id: "b1", name: "B社", archived: true }, { id: "b2", name: "B社", archived: false }, { id: "a", name: "A社", archived: false }],
  projects: [project("p0", "旧サイト", "a", true), project("p1", "新サイト", "a"), project("p2", "サイト監視", undefined), project("p3", "社内ツール", null)],
};
const names = (text: string, groups = searchable(site(), directory), limit?: number) =>
  find(groups, text, limit).groups.map(group => [group.title, ...group.entries.map(entry => entry.title)]);

test("search finds pages, clients and projects by name", () => {
  assert.deepEqual(names("ａ社"), [["取引先", "A社"]]);
  assert.deepEqual(names("b社"), [["取引先", "B社（b2）", "B社（b1）"]]);
  // Names that start with the text come first and finished projects last.
  assert.deepEqual(names("サイト"), [["案件", "サイト監視", "新サイト", "旧サイト"]]);
  assert.deepEqual(names("サイト 新"), [["案件", "新サイト"]]);
  assert.deepEqual(names("ない"), []);
  assert.deepEqual(names(" ").map(([title]) => title), ["ページ"]);
  const limited = find(searchable(site(), directory), "サイト", 2);
  assert.equal(limited.more, 1);
  assert.equal(limited.groups[0]!.entries.length, 2);
});

test("results say where a project belongs and open its address", () => {
  const [, clients, projects] = searchable(site(), directory);
  assert.deepEqual(clients!.entries.map(({ detail, href }) => [detail, href]), [
    ["稼働の内訳", "/?view=work&client=b2"], ["稼働の内訳", "/?view=work&client=a"], ["稼働の内訳 · 終了済み", "/?view=work&client=b1"]]);
  assert.deepEqual(projects!.entries.map(({ detail, href }) => [detail, href]), [
    ["A社", "/?view=projects&project=p1"], ["所属が未確定", "/?view=projects&project=p2"],
    ["所属履歴不明", "/?view=projects&project=p3"], ["A社 · 終了済み", "/?view=projects&project=p0"]]);
});

test("search offers nothing without a page to open", () => {
  assert.deepEqual(names("社", searchable(site(["work"]), directory)), [["案件", "社内ツール"]]);
  assert.deepEqual(names("案件の所属", searchable(site(["projects"]), directory)), []);
  assert.deepEqual(names("A社", searchable(site(), null)), []);
});
