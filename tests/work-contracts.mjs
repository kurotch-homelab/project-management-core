import assert from "node:assert/strict";
import { openPage } from "./controls.mjs";

export const button = (page, name) => page.getByRole("button", { name, exact: true });
export const dialog = (page, name) => page.getByRole("dialog", { name, exact: true });
export const company = (page, client) => page.getByRole("listitem").filter({ has: button(page, `${client}の内訳`) });

export async function openEditor(page, client, month) {
  await button(page, `${client}の内訳`).click();
  await button(page, "月別契約を編集").click();
  const editor = dialog(page, `${client} · ${month} の契約編集`);
  await editor.waitFor();
  return editor;
}

export async function checkWorkContracts(page, origin, width) {
  await page.setViewportSize({ width, height: 800 });
  await page.getByRole("link", { name: "稼働一覧を開く" }).click();
  const month = page.getByLabel("対象月");
  const adjust = page.getByRole("checkbox", { name: "要調整" });
  const a = company(page, "A社");
  const b = company(page, "B社");
  const workUrl = page.url();
  assert.equal(await month.inputValue(), "2025-12");
  await adjust.focus();
  await page.keyboard.press("Space");
  await a.getByText("3h不足見込み").waitFor();
  await b.getByText("3h超過見込み").waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.keyboard.press("Tab");
  const trigger = button(page, "A社の内訳");
  assert.ok(await trigger.evaluate((node) => node === document.activeElement));
  await page.keyboard.press("Enter");
  const detail = dialog(page, "A社 · 2025-12 の内訳");
  const bounds = await detail.boundingBox();
  assert.equal(Math.round(bounds.x + bounds.width), await page.locator("#app-header").evaluate(bar => bar.getBoundingClientRect().right));
  assert.equal(bounds.x === 0, width === 375);
  const table = detail.getByRole("table", { name: "案件・日別の請求実績" });
  assert.equal(await table.locator("tbody tr").count(), 5);
  await detail.getByLabel("案件", { exact: true }).selectOption({ label: "保守" });
  assert.equal(await table.locator("tbody tr").count(), 1);
  await table.getByRole("row", { name: "2025-12-04 保守 8h" }).waitFor();
  await page.keyboard.press("Escape");
  assert.ok(await trigger.evaluate((node) => node === document.activeElement));
  assert.ok(await adjust.isChecked());

  const other = await page.context().newPage();
  try {
    await other.goto(workUrl);
    const stale = await openEditor(other, "A社", "2025-12");
    const editor = await openEditor(page, "A社", "2025-12");
    await editor.getByLabel("下限（時間）").fill("61");
    await button(editor, "契約を保存").click();
    await editor.getByText("上限は下限以上にしてください。").waitFor();
    await editor.getByLabel("下限（時間）").fill("37");
    await button(editor, "契約を保存").press("Enter");
    await detail.getByText("契約内").waitFor();
    await page.keyboard.press("Escape");
    assert.ok(await adjust.isChecked());
    assert.equal(await a.count(), 0);
    await b.getByText("3h超過見込み").waitFor();

    await stale.getByLabel("上限（時間）").fill("10");
    await stale.getByLabel("下限（時間）").fill("");
    await button(stale, "契約を保存").click();
    await stale.getByText("契約の版が競合しました").waitFor();
    assert.ok(await button(stale, "契約を保存").isDisabled());
    assert.equal(await stale.getByLabel("上限（時間）").inputValue(), "10");
    await button(stale, "最新版を読み直す").click();
    await button(other, "月別契約を編集").click();
    assert.equal(await stale.getByLabel("下限（時間）").inputValue(), "37");
    assert.equal(await stale.getByLabel("上限（時間）").inputValue(), "60");
  } finally {
    await other.close();
  }

  await page.reload();
  await a.getByText("契約内").waitFor();
  await b.getByText("3h超過見込み").waitFor();
  await month.fill("2025-11");
  await a.getByText("上限 10h", { exact: true }).waitFor();
  await b.getByText("契約未設定").waitFor();
  const editor = await openEditor(page, "B社", "2025-11");
  assert.equal(await editor.getByLabel("下限（時間）").inputValue(), "");
  await editor.getByLabel("上限（時間）").fill("0");
  // Two tabs submit version zero together. Only one can create November's contract.
  const competitor = await page.context().newPage();
  try {
    await competitor.goto(workUrl);
    await competitor.getByLabel("対象月").fill("2025-11");
    const competing = await openEditor(competitor, "B社", "2025-11");
    await competing.getByLabel("上限（時間）").fill("5");
    await Promise.all([button(editor, "契約を保存").click(), button(competing, "契約を保存").click()]);
    const [loser, winner, maximum] = await Promise.race([
      competing.getByText("契約の版が競合しました").waitFor().then(() => [competing, page, "0"]),
      editor.getByText("契約の版が競合しました").waitFor().then(() => [editor, competitor, "5"]),
    ]);
    await dialog(winner, "B社 · 2025-11 の内訳").getByText(`上限 ${maximum}h`, { exact: true }).waitFor();
    await button(loser, "最新版を読み直す").click();
    await dialog(page, "B社 · 2025-11 の内訳").getByText(`上限 ${maximum}h`, { exact: true }).waitFor();
  } finally {
    await competitor.close();
  }
  await button(dialog(page, "B社 · 2025-11 の内訳"), "戻る").click();
  await adjust.check();
  await page.getByText("要調整のクライアントはありません。").waitFor();
  await month.fill("2025-10");
  await page.getByText("この月のデータはありません。").waitFor();

  await page.getByRole("link", { name: "予測準備中・取得失敗のデモを見る" }).click();
  await a.getByRole("definition").filter({ hasText: /^0h/ }).waitFor();
  await a.getByText("予測準備中", { exact: true }).first().waitFor();
  await button(page, "B社の内訳").click();
  const unavailable = dialog(page, "B社 · 2025-12 の内訳");
  await unavailable.getByText("B社の請求実績を取得できません。").waitFor();
  assert.equal(await unavailable.getByRole("definition").filter({ hasText: /^0h/ }).count(), 0);
  await button(unavailable, "再試行").click();
  await page.keyboard.press("Escape");

  // Simulate one failed read before the monthly list can be displayed.
  await page.addInitScript(() => {
    if (new URLSearchParams(location.search).get("view") !== "work") return;
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key.startsWith("work-demo:")) {
        Storage.prototype.getItem = get;
        throw new Error("Demo read failed");
      }
      return get.call(this, key);
    };
  });
  await page.goto(workUrl);
  await page.getByText("2025-12の稼働一覧を取得できません。").waitFor();
  await button(page, "再試行").press("Enter");
  await a.getByText("下限 37h · 上限 60h").waitFor();
  await b.getByText("上限 20h", { exact: true }).waitFor();
  await openPage(page, "ホーム");
  await button(page, "A社の案件内訳").getByText("契約内").waitFor();
  await button(page, "B社の案件内訳").getByText("3h超過見込み").waitFor();
  await page.getByRole("region", { name: "今月" }).getByText("43%").waitFor();
  assert.equal(new URL(page.url()).origin, origin);
}
