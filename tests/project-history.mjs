import assert from "node:assert/strict";

export async function checkProjectHistory(page, origin) {
  const writes = [];
  page.on("request", request => { if (request.method() === "PUT") writes.push(request.postDataJSON()); });
  await page.goto(origin + "/?demo");
  await page.getByRole("button", { name: "今月の実績 120h", exact: true }).press("Enter");
  const actual = page.getByRole("dialog", { name: "今月の実績内訳" });
  await actual.getByRole("row", { name: "2025-12-19 所属履歴不明・保守 6h" }).waitFor();
  await actual.getByRole("row", { name: "2025-12-19 案件未割当 1h" }).waitFor();
  await page.keyboard.press("Escape");
  const api = origin + "/v1/projects";
  const [directory] = await Promise.all([
    page.waitForResponse(r => r.url() === api && r.request().method() === "GET"),
    page.getByRole("link", { name: "案件の所属を開く" }).press("Enter"),
  ]);
  assert.equal(directory.status(), 200);

  const edit = page.getByRole("button", { name: "開発（dev）の所属を編集" });
  const dialog = page.getByRole("dialog");
  const from = dialog.getByLabel("適用日（Asia/Tokyo）");
  const confirm = dialog.getByRole("button", { name: "変更を確認" });
  await edit.waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(await page.getByRole("button", { name: /開発.*の所属を編集/ }).count(), 2);
  await edit.press("Enter");
  await from.fill("2025-12-20");
  await from.focus();
  const client = dialog.getByLabel("変更後のクライアント");
  // Chromium can visit each segment of a native date field before the next control.
  for (let step = 0; step < 5 && !await client.evaluate(el => document.activeElement === el); step++) {
    await page.keyboard.press("Tab");
  }
  assert.ok(await client.evaluate(el => document.activeElement === el));
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.ok(await confirm.evaluate(el => document.activeElement === el));
  await page.keyboard.press("Enter");
  const bounds = await dialog.boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize().width + 1);
  await dialog.getByText("変更前　A社（a）", { exact: true }).waitFor();
  await dialog.getByText("変更後　B社（b）", { exact: true }).waitFor();
  await dialog.getByText("適用期間　2025-12-20 から 終了日なし", { exact: true }).waitFor();
  assert.equal(writes.length, 0);
  await dialog.getByRole("button", { name: "取消", exact: true }).press("Enter");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await edit.evaluate(element => document.activeElement === element));
  assert.equal(writes.length, 0);
  await edit.press("Enter");
  assert.equal(await from.inputValue(), "2025-12-24");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });

  await edit.press("Enter");
  await from.fill("2025-12-20");
  await confirm.press("Enter");
  const [saved] = await Promise.all([
    page.waitForResponse(r => r.url() === api && r.request().method() === "PUT"),
    dialog.getByRole("button", { name: "確定して保存" }).press("Enter"),
  ]);
  assert.equal(saved.status(), 204);
  await page.getByText("所属変更を保存しました。", { exact: true }).waitFor();
  await page.getByText("確認済み　B社（b）", { exact: true }).waitFor();
  assert.equal(writes.length, 1);
  await page.reload();
  await page.getByText("2025-12-20 から 終了日なし　B社（b）", { exact: true }).waitFor();
  await page.getByText("2025-11-01 から 2025-12-20 の前日まで　A社（a）", { exact: true }).waitFor();

  await page.route(api, route => route.fulfill({ status: 503, json: { code: "unavailable" } }));
  await page.getByRole("button", { name: "再読み込み" }).press("Enter");
  await page.getByText("案件の所属履歴を取得できません。", { exact: true }).waitFor();
  await page.unroute(api);
  await page.getByRole("button", { name: "再読み込み" }).press("Enter");
  await edit.waitFor();
  assert.equal(writes.length, 1);
}
