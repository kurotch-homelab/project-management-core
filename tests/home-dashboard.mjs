import assert from "node:assert/strict";

const periodCases = [
  { name: "今日", actual: "8h", baseline: "9h", rate: "88.9%", pending: "45分", dates: ["2025-12-24"], candidates: 2 },
  { name: "今週", actual: "17h", baseline: "63h", rate: "27%", pending: "1h30分", dates: ["2025-12-22", "2025-12-24"], candidates: 3 },
  { name: "今月", actual: "120h", baseline: "279h", rate: "43%", pending: "4h30分", dates: ["2025-12-01", "2025-12-24"], candidates: 4 },
];

async function isFocused(locator) {
  assert.ok(await locator.evaluate((element) => element === document.activeElement));
}

async function tabTo(page, locator) {
  await page.keyboard.press("Tab");
  await isFocused(locator);
}

async function backTo(page, dialog, trigger) {
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await isFocused(trigger);
}

export async function checkBaselineDescriptions(page) {
  const session = await page.context().newCDPSession(page);
  const descriptions = [];
  try {
    for (const { name, actual } of periodCases) {
      const label = `${name}の実績 ${actual}`;
      await page.getByRole("button", { name: label, exact: true }).focus();
      const { nodes } = await session.send("Accessibility.getFullAXTree");
      const focused = nodes.find((node) => node.role?.value === "button" &&
        node.properties.some((property) => property.name === "focused" && property.value.value));
      assert.equal(focused?.name.value, label);
      descriptions.push(focused.description?.value);
    }
  } finally {
    await session.detach();
  }
  assert.deepEqual(descriptions, periodCases.map(({ baseline }) => `基準 ${baseline}`));
}

export async function checkCandidateReturn(page) {
  // A short viewport makes the list scroll when its last candidate receives focus.
  await page.setViewportSize({ width: page.viewportSize().width, height: 200 });
  const period = page.getByRole("button", { name: "今週の未登録 1h30分" });
  const list = page.getByRole("dialog", { name: "今週の未登録候補" });
  const detail = page.getByRole("dialog", { name: "未登録候補の詳細" });
  const back = { name: "戻る", exact: true };
  await period.focus();
  for (const dismiss of ["Escape", "Enter"]) {
    const homeScroll = await page.evaluate(() => window.scrollY);
    await page.keyboard.press("Enter");
    await list.waitFor();
    await isFocused(list.getByRole("button", back));
    const rows = list.getByRole("button", { name: /の候補$/ });
    for (const row of await rows.all()) await tabTo(page, row);
    const selected = list.getByRole("button", { name: "2025-12-22 17:00–17:45 技術支援の候補" });
    await isFocused(selected);
    const listScroll = await list.evaluate((dialog) => dialog.scrollTop);
    assert.ok(listScroll > 0);

    await page.keyboard.press("Enter");
    await detail.waitFor();
    await isFocused(detail.getByRole("button", back));
    await page.keyboard.press(dismiss);
    await detail.waitFor({ state: "detached" });
    assert.equal(await page.locator("dialog[open]").count(), 1);
    await isFocused(selected);
    assert.equal(await list.evaluate((dialog) => dialog.scrollTop), listScroll);

    if (dismiss === "Enter") {
      for (let index = await rows.count(); index > 0; index--) await page.keyboard.press("Shift+Tab");
      await isFocused(list.getByRole("button", back));
    }
    await page.keyboard.press(dismiss);
    await list.waitFor({ state: "detached" });
    await isFocused(period);
    assert.equal(await page.evaluate(() => window.scrollY), homeScroll);
  }
}

export async function checkDashboard(page, width) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const panel = (name) => page.getByRole("dialog", { name, exact: true });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const today = page.getByRole("region", { name: "今日" });
  const week = page.getByRole("region", { name: "今週" });
  const a = await today.boundingBox();
  const b = await week.boundingBox();
  if (width === 375) assert.ok(b.y >= a.y + a.height);
  else assert.ok(b.x >= a.x + a.width - 1 && b.y === a.y);

  const review = button("未登録を確認（4件）");
  await tabTo(page, review);
  await page.keyboard.press("Enter");
  const monthPanel = panel("今月の未登録候補");
  await monthPanel.waitFor();
  assert.equal(await monthPanel.getByRole("listitem").count(), 4);
  await backTo(page, monthPanel, review);

  for (const { name, actual, baseline, rate, pending, dates, candidates } of periodCases) {
    const region = page.getByRole("region", { name });
    assert.ok(await region.getByText(`基準 ${baseline}`, { exact: true }).isVisible());
    assert.ok(await region.getByText(rate, { exact: true }).isVisible());

    const actualButton = button(`${name}の実績 ${actual}`);
    await tabTo(page, actualButton);
    await page.keyboard.press("Enter");
    const breakdown = panel(`${name}の実績内訳`);
    await breakdown.waitFor();
    assert.ok(await breakdown.getByText(`合計 ${actual}`).isVisible());
    const dateCells = await breakdown.locator("tbody tr td:first-child").allTextContents();
    assert.equal(dateCells[0], dates[0]);
    assert.equal(dateCells.at(-1), dates.at(-1));
    await backTo(page, breakdown, actualButton);

    const pendingButton = button(`${name}の未登録 ${pending}`);
    await tabTo(page, pendingButton);
    await page.keyboard.press("Space");
    const list = panel(`${name}の未登録候補`);
    await list.waitFor();
    assert.ok(await list.getByText(`合計 ${pending}`).isVisible());
    assert.equal(await list.getByRole("listitem").count(), candidates);
    const item = list.getByRole("button", { name: "2025-12-24 08:00–08:30 開発の候補" });
    await item.click();
    const detail = panel("未登録候補の詳細");
    await detail.waitFor();
    assert.ok(await detail.getByText("08:00–08:30（日本時間）").isVisible());
    await detail.getByRole("button", { name: "戻る" }).click();
    await isFocused(item);
    assert.equal(await list.getByRole("listitem").count(), candidates);
    await backTo(page, list, pendingButton);
  }

  for (const [company, project, total, maximum, remaining, forecast, difference] of [
    ["A社", "保守", "28h", "60h", "32h", "約37h", "約3h不足見込み"],
    ["B社", "技術支援", "16h", "20h", "4h", "約23h", "約3h超過見込み"],
  ]) {
    const row = button(`${company}の案件内訳`);
    for (const text of [`実績 ${total}`, `上限 ${maximum}`, `上限まで ${remaining}`, `見込み ${forecast}`, difference]) {
      assert.ok(await row.getByText(text, { exact: true }).isVisible());
    }
    await tabTo(page, row);
    await page.keyboard.press("Enter");
    const details = panel(`${company}の案件内訳`);
    await details.waitFor();
    assert.ok(await details.getByText(`2025-12 · 実績 ${total}`).isVisible());
    assert.ok(await details.getByRole("cell", { name: `${company}・${project}` }).first().isVisible());
    const bounds = await details.boundingBox();
    // The panel reaches the edge of the page. The room of the scrollbar beside it stays, so opening the panel moves nothing.
    assert.equal(Math.round(bounds.x + bounds.width), await page.locator("#app-header").evaluate(bar => bar.getBoundingClientRect().right));
    if (width === 375) assert.equal(bounds.x, 0);
    else assert.ok(bounds.x > 0);
    await backTo(page, details, row);
  }

  const recent = [
    ["2025-12-24", "17:00–17:15", "開発"],
    ["2025-12-24", "08:00–08:30", "開発"],
    ["2025-12-22", "17:00–17:45", "技術支援"],
  ];
  assert.equal(await page.getByRole("button", { name: /の候補$/ }).count(), recent.length);
  for (const [date, time, project] of recent) {
    const row = button(`${date} ${time} ${project}の候補`);
    await tabTo(page, row);
    const scrollY = await page.evaluate(() => window.scrollY);
    await page.keyboard.press("Enter");
    const detail = panel("未登録候補の詳細");
    await detail.waitFor();
    for (const text of [date, `${time}（日本時間）`, project]) {
      assert.ok(await detail.getByText(text, { exact: true }).isVisible());
    }
    await backTo(page, detail, row);
    assert.equal(await page.evaluate(() => window.scrollY), scrollY);
  }
  // Pointer entry from the home row must open only that record, even for the same day/project.
  const morning = button("2025-12-24 08:00–08:30 開発の候補");
  await morning.click();
  const detail = panel("未登録候補の詳細");
  await detail.waitFor();
  assert.ok(await detail.getByText("08:00–08:30（日本時間）").isVisible());
  await backTo(page, detail, morning);
  assert.ok(await button("今月の実績 120h").isVisible());
  for (const [triggerName, title] of [
    ["今週の実績 17h", "今週の実績内訳"], ["今週の未登録 1h30分", "今週の未登録候補"], ["B社の案件内訳", "B社の案件内訳"],
  ]) {
    const trigger = button(triggerName);
    await trigger.click();
    await panel(title).getByRole("button", { name: "戻る" }).click();
    await isFocused(trigger);
  }
}
