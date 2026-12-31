import assert from "node:assert/strict";
import test from "node:test";
import { button, dialog } from "../tests/work-contracts.mjs";
import { colorScheme, startDemo, width } from "./http-demo.fixture.mjs";

const month = "/v1/monthly-contracts?month=2025-12";
const focused = locator => locator.evaluate(el => el === document.activeElement);

async function waitForCapture(promise, name, operation) {
  const deadline = Promise.withResolvers();
  const timer = setTimeout(() => deadline.reject(new Error(`Timed out waiting for ${operation} (${name}, 2025-12)`)), 10_000);
  try {
    return await Promise.race([promise, deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

for (const [name, field, initial, within, warning] of [
  ["A社", "下限（時間）", "40", "37", "約3h不足見込み"],
  ["B社", "上限（時間）", "20", "23", "約3h超過見込み"],
]) {
  test(`return to the reinserted ${name} row at ${width}px (${colorScheme})`, { timeout: 45_000 }, async t => {
    const { context, origin, holdRead } = await startDemo(t);
    const page = await context.newPage();
    const [time] = await Promise.all([page.waitForResponse(origin + "/v1/time-summary"), page.goto(origin + "/demo")]);
    const { periods } = await time.json();
    for (const [period, label] of [["today", "今日"], ["week", "今週"], ["month", "今月"]]) {
      const hours = periods[period].actual.seconds / 3600;
      await button(page, `${label}の実績 ${hours}h`).waitFor();
    }
    await page.getByRole("link", { name: "要調整を開く" }).press("Enter");
    const opener = button(page, name + "の内訳");
    const detail = dialog(page, name + " · 2025-12 の内訳");
    const editor = dialog(page, name + " · 2025-12 の契約編集");
    const back = button(detail, "戻る");
    const edit = button(detail, "月別契約を編集");
    let version = 1;

    for (const dismiss of ["Escape", "Enter"]) {
      const original = await opener.elementHandle();
      await opener.press("Enter");
      for (const [from, to, status] of [[initial, within, "契約内"], [within, initial, warning]]) {
        assert.ok(await focused(back));
        await page.keyboard.press("Tab");
        assert.ok(await focused(edit));
        await page.keyboard.press("Enter");
        await editor.getByText("編集元の版 " + version).waitFor();
        assert.equal(await editor.getByLabel(field).inputValue(), from);
        await editor.getByLabel(field).fill(to);

        // Commit the real PUT, then delay its delivery independently of the following GET.
        const stored = Promise.withResolvers();
        const release = Promise.withResolvers();
        await page.route(origin + "/v1/monthly-contracts", async route => {
          const response = await route.fetch();
          stored.resolve(response);
          await release.promise;
          await route.fulfill({ response });
        }, { times: 1 });
        const read = holdRead(month);
        try {
          await button(editor, "契約を保存").press("Enter");
          const response = await waitForCapture(stored.promise, name, "contract PUT response");
          assert.equal(response.status(), 200);
          assert.equal((await response.json()).version, ++version);
          assert.ok(await editor.getByLabel(field).isDisabled());
          await page.keyboard.press("Escape");
          assert.ok(await editor.isVisible());
          release.resolve();
          assert.equal(await waitForCapture(read.captured, name, "monthly GET after saving"), 200);
          await editor.waitFor({ state: "detached" });
          assert.ok(await focused(back));
          assert.ok(await edit.isDisabled());
        } finally {
          release.resolve();
          read.deliver();
        }
        await detail.getByText(status, { exact: true }).waitFor();
        assert.ok(await focused(back));
        assert.equal(await original.evaluate(node => node.isConnected), false);
      }
      await page.keyboard.press(dismiss);
      await detail.waitFor({ state: "detached" });
      await opener.waitFor();
      // Include the next paint so the old deferred heading restoration is observable.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      assert.ok(await focused(opener), `focus must return to the reinserted ${name} button`);
      await page.keyboard.press(name === "A社" ? "Tab" : "Shift+Tab");
      assert.ok(await focused(button(page, name === "A社" ? "B社の内訳" : "A社の内訳")));
    }
  });
}

test(`return from filtered rows that stay absent at ${width}px (${colorScheme})`, { timeout: 45_000 }, async t => {
  const { context, origin, holdRead } = await startDemo(t);
  const page = await context.newPage();
  await page.goto(origin + "/demo?view=work&month=2025-12&filter=adjust");
  const a = button(page, "A社の内訳");
  const b = button(page, "B社の内訳");
  async function saveWithin(name, field, value, beforeDelivery) {
    await button(page, name + "の内訳").press("Enter");
    const detail = dialog(page, name + " · 2025-12 の内訳");
    await button(detail, "月別契約を編集").press("Enter");
    const editor = dialog(page, name + " · 2025-12 の契約編集");
    await editor.getByLabel(field).fill(value);
    const held = holdRead(month);
    try {
      await button(editor, "契約を保存").press("Enter");
      assert.equal(await waitForCapture(held.captured, name, "monthly GET after saving"), 200);
      await editor.waitFor({ state: "detached" });
      await beforeDelivery?.(detail);
    } finally {
      held.deliver();
    }
    return detail;
  }
  await saveWithin("A社", "下限（時間）", "37", async detail => {
    await page.keyboard.press("Escape");
    await detail.waitFor({ state: "detached" });
    assert.ok(await focused(a));
    await page.keyboard.press("Tab");
    assert.ok(await focused(b));
  });
  await a.waitFor({ state: "detached" });
  assert.ok(await focused(b));

  const last = await saveWithin("B社", "上限（時間）", "23");
  await last.getByText("契約内", { exact: true }).waitFor();
  await button(last, "戻る").press("Enter");
  await last.waitFor({ state: "detached" });
  assert.ok(await focused(page.getByRole("heading", { name: "クライアント別の稼働" })));
});
