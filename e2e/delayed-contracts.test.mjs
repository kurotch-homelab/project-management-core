import assert from "node:assert/strict";
import test from "node:test";
import { button, dialog } from "../tests/work-contracts.mjs";
import { colorScheme, startDemo, width } from "./http-demo.fixture.mjs";

const contracts = "/v1/monthly-contracts";
const month = contracts + "?month=2025-12";

async function saveAndHoldRead(page, origin, editor, label, hours, held) {
  await editor.getByLabel(label).fill(hours);
  const [saved] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + contracts && r.request().method() === "PUT"),
    button(editor, "契約を保存").press("Enter"),
  ]);
  assert.equal(saved.status(), 200);
  await editor.waitFor({ state: "detached" });
  assert.equal(await held.captured, 200);
}

test(`home waits for the saved version at ${width}px (${colorScheme})`, { timeout: 30_000 }, async t => {
  const { context, origin, holdRead } = await startDemo(t);
  const page = await context.newPage();
  await page.goto(origin + "/demo");
  const trigger = button(page, "A社の案件内訳");
  await trigger.press("Enter");
  const detail = dialog(page, "A社 · 2025-12 の内訳");
  const edit = button(detail, "月別契約を編集");
  await edit.press("Enter");
  const editor = dialog(page, "A社 · 2025-12 の契約編集");
  await editor.getByText("編集元の版 1").waitFor();

  const priorRead = holdRead(month);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  assert.equal(await priorRead.captured, 200);
  const savedRead = holdRead(month);
  await saveAndHoldRead(page, origin, editor, "下限（時間）", "37", savedRead);
  await page.keyboard.press("Escape");
  await trigger.press("Enter");
  if (!await edit.isDisabled()) await edit.press("Enter");
  const versions = await editor.getByText(/編集元の版/).allTextContents();
  assert.deepEqual(versions, [], "the old version must not reopen while the saved contract is being read");

  savedRead.deliver();
  await detail.getByText("契約内", { exact: true }).waitFor();
  await edit.press("Enter");
  await editor.getByText("編集元の版 2").waitFor();
  assert.equal(await editor.getByLabel("下限（時間）").inputValue(), "37");
  await editor.getByLabel("下限（時間）").fill("36");
  const [late] = await Promise.all([page.waitForResponse(origin + month), priorRead.deliver()]);
  assert.equal((await late.json()).clients.find(row => row.contract.clientId === "a").contract.version, 1);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await editor.getByLabel("下限（時間）").inputValue(), "36");
  await editor.getByText("編集元の版 2").waitFor();
  await page.keyboard.press("Escape");
  await detail.getByText("下限 37h · 上限 60h").waitFor();
});

test(`removing a row preserves the user's new focus at ${width}px (${colorScheme})`, { timeout: 30_000 }, async t => {
  const { context, origin, holdRead } = await startDemo(t);
  const page = await context.newPage();
  await page.goto(origin + "/demo?view=work&month=2025-12&filter=adjust");
  const trigger = button(page, "B社の内訳");
  await trigger.press("Enter");
  const detail = dialog(page, "B社 · 2025-12 の内訳");
  await button(detail, "月別契約を編集").press("Enter");
  const editor = dialog(page, "B社 · 2025-12 の契約編集");
  const held = holdRead(month);
  await saveAndHoldRead(page, origin, editor, "上限（時間）", "23", held);
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "detached" });
  assert.ok(await trigger.evaluate(node => node === document.activeElement));
  // Leave the row before the refresh removes it.
  const filter = page.getByRole("checkbox", { name: "要調整" });
  for (let step = 0; step < 2 && !await filter.evaluate(el => el === document.activeElement); step++) {
    await page.keyboard.press("Shift+Tab");
  }
  assert.ok(await filter.evaluate(el => el === document.activeElement));
  held.deliver();
  await trigger.waitFor({ state: "detached" });
  assert.ok(await filter.evaluate(el => el === document.activeElement));
  assert.ok(await filter.isChecked());
});

test(`a late December response preserves the January draft at ${width}px (${colorScheme})`, { timeout: 30_000 }, async t => {
  const { context, origin, holdRead } = await startDemo(t);
  const page = await context.newPage();
  await page.goto(origin + "/demo?view=work&month=2025-11");
  await button(page, "A社の内訳").waitFor();
  const selectMonth = page.getByLabel("対象月");
  const held = holdRead(month);
  await selectMonth.fill("2025-12");
  assert.equal(await held.captured, 200);
  await selectMonth.fill("2026-01");
  await button(page, "A社の内訳").press("Enter");
  const detail = dialog(page, "A社 · 2026-01 の内訳");
  await button(detail, "月別契約を編集").press("Enter");
  const editor = dialog(page, "A社 · 2026-01 の契約編集");
  const minimum = editor.getByLabel("下限（時間）");
  await editor.getByText("編集元の版 0").waitFor();
  await minimum.fill("12");
  const [late] = await Promise.all([page.waitForResponse(origin + month), held.deliver()]);
  assert.equal((await late.json()).month, "2025-12");
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await minimum.inputValue(), "12");
  assert.ok(await minimum.evaluate(el => el === document.activeElement));
  await editor.getByText("編集元の版 0").waitFor();
  await page.keyboard.press("Escape");
  await detail.getByText("契約未設定").waitFor();
  assert.equal(await selectMonth.inputValue(), "2026-01");
});
