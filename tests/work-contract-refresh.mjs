import assert from "node:assert/strict";
import { button, company, dialog, openEditor } from "./work-contracts.mjs";

const month = "2025-12";
const minimum = (editor) => editor.getByLabel("下限（時間）");
const maximum = (editor) => editor.getByLabel("上限（時間）");
const readError = "最新の契約を取得できません。編集中の値を保持しています。";

async function failNextRead(page) {
  await page.evaluate(() => {
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key.startsWith("work-demo:")) {
        Storage.prototype.getItem = get;
        throw new Error("Demo read failed");
      }
      return get.call(this, key);
    };
  });
}

async function expectFocus(locator) {
  await locator.page().waitForFunction((element) => element === document.activeElement, await locator.elementHandle());
}

async function saveLimit(page, client, field, value) {
  const editor = await openEditor(page, client, month);
  await field(editor).fill(value);
  await button(editor, "契約を保存").click();
  await editor.waitFor({ state: "detached" });
  await button(dialog(page, `${client} · ${month} の内訳`), "戻る").click();
}

export async function checkUndetermined(page, origin) {
  await page.goto(origin + "/?demo&view=work&sample=states");
  const filter = page.getByRole("checkbox", { name: "要調整" });
  await filter.press("Space");
  await page.getByText("要調整 0社 · 判定不能 2社").waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(await page.getByText("要調整のクライアントはありません。").count(), 0);
  for (const [client, reason] of [["A社", "予測準備中"], ["B社", "取得できません"]]) {
    await company(page, client).getByText(reason, { exact: true }).first().waitFor();
    const trigger = button(page, client + "の内訳");
    await trigger.press("Enter");
    const detail = dialog(page, `${client} · ${month} の内訳`);
    await failNextRead(page);
    await button(detail, "再試行").press("Enter");
    const warning = detail.getByText("最新の内訳を取得できません。前回取得した内容を表示しています。");
    await warning.waitFor();
    await button(detail, "再試行").press("Enter");
    await warning.waitFor({ state: "detached" });
    await page.keyboard.press("Escape");
    await expectFocus(trigger);
    assert.ok(await filter.isChecked());
  }
  await page.getByLabel("対象月").fill("2025-11");
  await page.getByText("要調整のクライアントはありません。").waitFor();
  assert.equal(await page.getByText(/判定不能/).count(), 0);
}

export async function checkDraftRecovery(page, origin) {
  const work = origin + "/?demo&view=work";
  await page.goto(work);
  const filter = page.getByRole("checkbox", { name: "要調整" });
  await filter.check();
  const editor = await openEditor(page, "A社", month);
  const detail = dialog(page, "A社 · 2025-12 の内訳");
  const save = button(editor, "契約を保存");
  const retry = button(editor, "再試行");
  const warning = editor.getByText(readError);
  const other = await page.context().newPage();
  await other.goto(work);

  await minimum(editor).fill("39");
  await failNextRead(page);
  await saveLimit(other, "B社", maximum, "25");
  await warning.waitFor();
  await editor.getByText("編集元の版 1").waitFor();
  assert.ok(await editor.evaluate((panel) => panel.scrollWidth <= panel.clientWidth));
  assert.equal(await minimum(editor).inputValue(), "39");
  assert.ok(await save.isDisabled());
  await minimum(editor).press("Enter");
  await retry.press("Enter");
  await warning.waitFor({ state: "detached" });
  assert.equal(await minimum(editor).inputValue(), "39");
  await save.press("Enter");
  await detail.getByText("下限 39h · 上限 60h").waitFor();
  await page.keyboard.press("Escape");
  await expectFocus(button(page, "A社の内訳"));
  assert.ok(await filter.isChecked());
  assert.equal(await company(page, "B社").count(), 0);

  // Refresh to a newer A without silently rebasing the draft on that version.
  await openEditor(page, "A社", month);
  await minimum(editor).fill("38");
  await failNextRead(page);
  await saveLimit(other, "A社", minimum, "35");
  await warning.waitFor();
  await retry.press("Enter");
  await warning.waitFor({ state: "detached" });
  await editor.getByText("編集元の版 2").waitFor();
  assert.equal(await minimum(editor).inputValue(), "38");
  await save.click();
  await editor.getByText("契約の版が競合しました").waitFor();
  await company(other, "A社").getByText("下限 35h · 上限 60h").waitFor();

  const latest = button(editor, "最新版を読み直す");
  await failNextRead(page);
  await latest.click();
  await warning.waitFor();
  assert.equal(await minimum(editor).inputValue(), "38");
  await retry.click();
  await warning.waitFor({ state: "detached" });
  await latest.click();
  await editor.waitFor({ state: "detached" });
  await button(detail, "月別契約を編集").press("Enter");
  assert.equal(await minimum(editor).inputValue(), "35");
  await editor.getByText("編集元の版 3").waitFor();
  await minimum(editor).fill("36");
  await save.press("Enter");
  await detail.getByText("下限 36h · 上限 60h").waitFor();
  await page.keyboard.press("Escape");
  await expectFocus(page.getByRole("heading", { name: "クライアント別の稼働" }));
  assert.ok(await filter.isChecked());
  await page.getByText("要調整のクライアントはありません。").waitFor();
}

export async function checkExampleIsolation(page, origin) {
  await page.goto(origin + "/?demo&view=work&sample=states");
  await saveLimit(page, "B社", maximum, "25");
  await page.getByRole("link", { name: "通常のデモに戻る" }).click();
  await company(page, "B社").getByText("上限 20h", { exact: true }).waitFor();
  await company(page, "B社").getByText("3h超過見込み").waitFor();
  await page.getByRole("link", { name: "ホームに戻る" }).click();
  const home = button(page, "B社の案件内訳");
  await home.getByText("上限 20h").waitFor();
  await home.getByText("3h超過見込み").waitFor();

  await page.getByRole("link", { name: "稼働一覧を開く" }).click();
  await saveLimit(page, "B社", maximum, "24");
  await page.getByRole("link", { name: "ホームに戻る" }).click();
  await home.getByText("上限 24h").waitFor();
  await home.getByText("契約内").waitFor();
  await page.getByRole("link", { name: "稼働一覧を開く" }).click();
  await page.getByRole("link", { name: "予測準備中・取得失敗のデモを見る" }).click();
  await company(page, "B社").getByText("上限 25h", { exact: true }).waitFor();
  await company(page, "A社").getByText("下限 40h · 上限 60h").waitFor();
  await page.getByLabel("対象月").fill("2025-11");
  await company(page, "B社").getByText("契約未設定").waitFor();
}
