import assert from "node:assert/strict";
import test from "node:test";
import { button, dialog } from "../tests/work-contracts.mjs";
import { colorScheme, startDemo, width } from "./http-demo.fixture.mjs";

test(`keyboard focus stays in the open breakdown after saving at ${width}px (${colorScheme})`, { timeout: 45_000 }, async t => {
  const { context, origin, holdRead } = await startDemo(t);
  const page = await context.newPage();
  const contracts = origin + "/v1/monthly-contracts";
  const month = "/v1/monthly-contracts?month=2025-12";
  await page.goto(origin + "/demo");
  const trigger = button(page, "A社の案件内訳");
  await trigger.press("Enter");
  const detail = dialog(page, "A社 · 2025-12 の内訳");
  const back = button(detail, "戻る");
  const edit = button(detail, "月別契約を編集");
  const project = detail.getByRole("combobox", { name: "案件" });
  const editor = dialog(page, "A社 · 2025-12 の契約編集");
  const minimum = editor.getByLabel("下限（時間）");
  const failNextRead = () => page.route(origin + month, route => route.fulfill({ status: 503 }), { times: 1 });
  const focused = locator => locator.evaluate(el => el === document.activeElement);

  async function save(hours, version) {
    await minimum.fill(hours);
    const [put] = await Promise.all([
      page.waitForResponse(r => r.url() === contracts && r.request().method() === "PUT"),
      button(editor, "契約を保存").press("Enter"),
    ]);
    assert.equal(put.status(), 200);
    const saved = await put.json();
    assert.equal(saved.minimumSeconds, Number(hours) * 3600);
    assert.equal(saved.version, version);
    await editor.waitFor({ state: "detached" });
  }

  await edit.press("Enter");
  assert.equal(await minimum.inputValue(), "40");
  const held = holdRead(month);
  await save("37", 2);
  assert.equal(await held.captured, 200);
  await detail.getByText("月別契約を再取得中").waitFor();
  assert.ok(await edit.isDisabled());
  const before = await page.evaluate(() => document.activeElement.tagName);
  const wasOnBack = await focused(back);
  held.deliver();
  await detail.getByText("下限 37h · 上限 60h").waitFor();
  const after = await page.evaluate(() => document.activeElement.tagName);
  assert.deepEqual([wasOnBack, await focused(back)], [true, true], `focus before/after monthly GET: ${before}/${after}`);
  assert.ok(await back.evaluate(el => el.matches(":focus-visible")));
  await page.keyboard.press("Tab");
  assert.ok(await focused(edit));
  await page.keyboard.press("Enter");
  await editor.getByText("編集元の版 2").waitFor();

  // A failed post-save read keeps the old version locked until a successful retry.
  await failNextRead();
  await save("36", 3);
  const retry = button(detail, "再試行");
  await retry.waitFor();
  assert.ok(await edit.isDisabled());
  assert.ok(await focused(back));
  await page.keyboard.press("Tab");
  assert.ok(await focused(retry));
  const retried = holdRead(month);
  await page.keyboard.press("Enter");
  assert.equal(await retried.captured, 200);
  await page.keyboard.press("Tab");
  assert.ok(await focused(project));
  retried.deliver();
  await detail.getByText("下限 36h · 上限 60h").waitFor();
  assert.ok(await focused(project), "completing the retry preserves the user's current control");

  // With immediate delivery, the refreshed contract and its new version are editable.
  await page.keyboard.press("Shift+Tab");
  assert.ok(await focused(edit));
  await page.keyboard.press("Enter");
  await editor.getByText("編集元の版 3").waitFor();
  await save("35", 4);
  await detail.getByText("下限 35h · 上限 60h").waitFor();
  assert.ok(await focused(back) || await focused(edit));

  // If the user stays on Retry, the refreshed view removes that focused button.
  await edit.press("Enter");
  await failNextRead();
  await save("34", 5);
  await retry.press("Enter");
  await detail.getByText("下限 34h · 上限 60h").waitFor();
  assert.ok(await focused(back));
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "detached" });
  assert.ok(await focused(trigger));
});
