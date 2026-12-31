import assert from "node:assert/strict";

/** Follow a menu entry with the keyboard. A narrow screen keeps the menu closed until it is asked for. */
export async function openPage(page, name) {
  const entry = page.getByRole("navigation", { name: "メニュー" }).getByRole("link", { name, exact: true });
  const toggle = page.getByRole("button", { name: "メニューを開く", exact: true });
  await entry.or(toggle).first().waitFor();
  if (!await entry.isVisible()) await toggle.press("Enter");
  await entry.press("Enter");
}

/** The heading receives focus once the page that was asked for is shown. */
export async function headingFocused(page, name) {
  await page.waitForFunction(name => {
    const { activeElement } = document;
    return activeElement.matches("main h1") && activeElement.textContent === name;
  }, name);
}

/** A Cloudscape Select is a button that opens a listbox. */
export async function chooseOption(control, option) {
  if ((await control.innerText()).trim() === option) return;
  await control.press("Enter");
  await control.page().getByRole("option", { name: option, exact: true }).click();
}

export async function assertChosen(control, option) {
  assert.equal((await control.innerText()).trim(), option);
}

export const noOrganization = "選択しない";
export const organizationSelect = page => page.getByLabel("組織", { exact: true });
export const saveOrganization = page => page.getByRole("button", { name: "保存", exact: true });
export const logout = page => page.getByRole("banner").getByRole("button", { name: "ログアウト", exact: true });
