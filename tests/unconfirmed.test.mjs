import assert from "node:assert/strict";
import test from "node:test";
import { openPage } from "./controls.mjs";
import { projectFixture } from "./owner-project-fixture.mjs";
import { clientId, organization } from "../packages/core-server/test/owner-fixture.ts";

const id = n => "00000000-0000-4000-8000-0000000003" + String(n).padStart(2, "0");

test("home and work list say when billable time has no confirmed client", { timeout: 60_000 }, async t => {
  const fixture = await projectFixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2025, 11, 24, 12) });
  const { upstream, origin } = fixture;
  upstream.clients[0].name = "A社";
  upstream.extraProjects.push(...[1, 2].map(n => ({ id: id(n), name: "案件" + n, client_id: clientId, is_archived: false, is_billable: true })));
  upstream.entries = [1, 2].map(n => ({ id: id(n + 10), project_id: id(n), type: "work", billable: true,
    start: `2025-12-0${n}T01:00:00Z`, end: `2025-12-0${n}T0${n + 1}:00:00Z` }));
  const november = (n, project_id, end) => ({ ...upstream.entries[0], id: id(n), project_id, start: "2025-11-05T01:00:00Z", end });
  upstream.entries.push(november(21, id(1), "2025-11-05T06:00:00Z"), november(22, null, "2025-11-05T01:30:00Z"));
  const owner = await fixture.session(375, "dark");
  t.after(() => owner.context.close());
  await owner.select(organization);
  const page = owner.settings;
  const partial = page.getByText("取引先別の時間は一部だけです");
  const missing = (count, hours) => page.getByText(`所属が未確定の時間が ${hours}h あります（案件 ${count} 件）。`);

  await page.goto(origin);
  await missing(2, 3).waitFor();
  await page.getByRole("button", { name: "A社の案件内訳" }).getByText("実績 0h").waitFor();
  await openPage(page, "稼働一覧");
  await missing(2, 3).waitFor();
  // Every month counts its own time. A project without a client says nothing where it has no work.
  await page.getByLabel("対象月").fill("2025-11");
  await missing(1, 5).waitFor();
  await page.getByText("案件のない時間記録が 30分 あります。", { exact: false }).waitFor();
  await page.getByLabel("対象月").fill("2025-10");
  await page.getByRole("button", { name: "A社の内訳" }).waitFor();
  assert.equal(await partial.count(), 0);
  await page.getByLabel("対象月").fill("2025-11");
  await missing(1, 5).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await page.getByRole("link", { name: "案件の所属を確認" }).press("Enter");
  await page.getByRole("button", { name: "まとめて確定", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "取込時の取引先でまとめて確定" });
  await dialog.getByRole("checkbox", { name: "案件2を確定する" }).press("Space");
  await dialog.getByRole("checkbox", { name: "案件2を確定する" }).and(page.locator(":not(:checked)")).waitFor();
  await dialog.getByRole("textbox", { name: /^適用日/ }).fill("2025-12-01");
  await dialog.getByRole("button", { name: /件を確定$/ }).press("Enter");
  await dialog.getByRole("row").filter({ hasText: "案件1" }).getByText("確定しました").waitFor();
  await dialog.getByRole("button", { name: "一覧を再読み込み" }).press("Enter");

  await openPage(page, "ホーム");
  await missing(1, 2).waitFor();
  await page.getByRole("button", { name: "A社の案件内訳" }).getByText("実績 1h").waitFor();
  const { scope } = await (await owner.get("/v1/projects")).json();
  assert.equal((await owner.put("/v1/projects", { scope, projectId: id(2), version: 0, from: "2025-12-01", clientId })).status(), 204);
  await page.reload();
  await page.getByRole("button", { name: "A社の案件内訳" }).getByText("実績 3h").waitFor();
  assert.equal(await partial.count(), 0);

  // November still has time from before the memberships begin. Its notice leads straight to moving the start.
  await openPage(page, "稼働一覧");
  await page.getByLabel("対象月").fill("2025-11");
  await missing(1, 5).waitFor();
  await page.getByText("確定した所属の適用日より前の記録があります。", { exact: false }).waitFor();
  assert.equal(await page.getByRole("link", { name: "案件の所属を確認" }).count(), 0);
  await page.getByRole("link", { name: "適用日をまとめて早める" }).press("Enter");
  const earlier = page.getByRole("dialog", { name: "適用日をまとめて早める" });
  await earlier.getByText("過去の月は 0 か月です。", { exact: false }).waitFor();
  assert.equal(await earlier.getByRole("textbox", { name: /^適用日/ }).inputValue(), "2025-11-01");
  await earlier.getByRole("button", { name: /件の適用日を早める$/ }).press("Enter");
  await earlier.getByText(/件の適用日を 2025-11-01 に早めました。/).waitFor();
  await earlier.getByRole("button", { name: "一覧を再読み込み" }).press("Enter");
  await openPage(page, "稼働一覧");
  await page.getByLabel("対象月").fill("2025-11");
  await page.getByRole("button", { name: "A社の内訳" }).waitFor();
  await page.getByText("案件のない時間記録が 30分 あります。", { exact: false }).waitFor();
  assert.equal(await page.getByText(/所属が未確定の時間/).count(), 0);
  await page.locator(".work-row").filter({ hasText: "A社" }).getByText("5h", { exact: true }).waitFor();

  await openPage(page, "ホーム");
  await page.getByRole("button", { name: "A社の案件内訳" }).waitFor();
  // The header search opens the breakdown of a client. The address names it only while it is open.
  await page.keyboard.press("/");
  await page.keyboard.type("A社");
  await page.getByRole("option", { name: "A社" }).waitFor();
  await page.keyboard.press("Enter");
  const details = page.getByRole("dialog", { name: "A社 · 2025-12 の内訳" });
  await details.getByRole("cell", { name: "案件2", exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("client"), clientId);
  await details.getByRole("button", { name: "戻る" }).press("Enter");
  await details.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.activeElement.getAttribute("aria-label") === "A社の内訳");
  assert.equal(new URL(page.url()).search, "?view=work");
  await page.goto(origin + "/?view=work&client=" + id(99));
  await page.getByText(id(99) + "の稼働は 2025-12 の一覧にありません。").waitFor();
});
