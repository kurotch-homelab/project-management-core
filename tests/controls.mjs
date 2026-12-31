import assert from "node:assert/strict";

/** Follow a menu entry with the keyboard. A narrow screen keeps the menu closed until it is asked for. */
export async function openPage(page, name) {
  const entry = page.getByRole("navigation", { name: "メニュー" }).getByRole("link", { name, exact: true });
  const toggle = page.getByRole("button", { name: "メニューを開く", exact: true });
  await entry.or(toggle).first().waitFor();
  // An entry can still be on screen while the menu closes. Look at the menu again if it went away.
  for (let last = false; ; last = true) {
    if (await toggle.isVisible()) await toggle.press("Enter");
    try {
      return await entry.press("Enter", last ? {} : { timeout: 1000 });
    } catch (error) {
      if (last) throw error;
    }
  }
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
export const account = page => page.getByRole("banner").getByRole("button", { name: "アカウント", exact: true });
export async function logout(page) {
  await account(page).press("Enter");
  await page.getByRole("menuitem", { name: "ログアウト", exact: true }).press("Enter");
}
