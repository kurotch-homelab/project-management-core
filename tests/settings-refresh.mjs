import { account, assertChosen, chooseOption, headingFocused, logout, noOrganization, openPage, organizationSelect } from "./controls.mjs";
import { foreground, revalidate, holdResponse } from "./foreground.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { organization, otherOrganization } from "../packages/core-server/test/owner-fixture.ts";

const choices = organizationSelect;
const login = page => page.getByRole("button", { name: "ログイン", exact: true });
const selected = page => page.getByText("組織を選択済み", { exact: true });
const unselected = page => page.getByText("組織は未選択", { exact: true });

async function openOwner(page, origin) {
  await page.goto(origin + "/?view=settings");
  await login(page).press("Enter");
  await choices(page).waitFor();
  await unselected(page).waitFor();
}

export async function checkSettingsErrors(page, { origin }) {
  await openOwner(page, origin);
  const url = origin + "/v1/settings";
  const retry = page.getByRole("button", { name: "再試行" });
  await chooseOption(choices(page), organization);
  await page.route(url, route => route.fulfill({ status: 503 }), { times: 1 });
  await page.reload();
  await retry.waitFor();
  assert.ok(await account(page).isEnabled());
  assert.equal(await choices(page).count(), 0);

  await page.route(url, route => route.abort("failed"), { times: 1 });
  await Promise.all([page.waitForEvent("requestfailed", req => req.url() === url), retry.press("Enter")]);
  await retry.press("Enter");
  await unselected(page).waitFor();
  await assertChosen(choices(page), noOrganization);

  await page.route(url, route => route.fulfill({ status: 503 }), { times: 1 });
  assert.equal(await revalidate(page, "focus", url), 503);
  await retry.waitFor();
  await page.route(origin + "/auth/logout", route => route.fulfill({ status: 503 }), { times: 1 });
  await logout(page);
  await page.getByText("ログアウトできません。再度お試しください。").waitFor();
  assert.ok(await retry.isEnabled());
  const beforeLogout = await holdResponse(page, url, "GET");
  await foreground(page, "focus");
  assert.equal(await beforeLogout.captured, 200);
  await logout(page);
  await login(page).waitFor();
  await beforeLogout.release();
  assert.ok(await login(page).isVisible());
  assert.equal(await page.getByText("ログアウトできません。再度お試しください。").count(), 0);
  assert.equal(await choices(page).count(), 0);
  assert.equal((await page.request.get(url)).status(), 401);
}

export async function checkSettingsTabs(page, { origin, upstream }) {
  await openOwner(page, origin);
  const url = origin + "/v1/settings";
  const save = page.getByRole("button", { name: "保存" });
  await chooseOption(choices(page), organization);
  assert.equal(await revalidate(page, "focus", url), 200);
  await assertChosen(choices(page), organization);
  assert.ok(await save.isEnabled());

  // Two events at once, as when a tab comes to the front. The older answer arrives first and is dropped, the newer one counts.
  const dropped = page.waitForResponse(response => response.url() === url);
  await foreground(page, "focus");
  assert.equal(await revalidate(page, "visibilitychange", url), 200);
  assert.equal((await dropped).status(), 200);
  await assertChosen(choices(page), organization);
  assert.ok(await save.isEnabled());

  const beforeSave = await holdResponse(page, url, "GET");
  await foreground(page, "pageshow");
  assert.equal(await beforeSave.captured, 200);
  await save.press("Enter");
  await selected(page).waitFor();
  await beforeSave.release();
  assert.ok(await selected(page).isVisible());
  await assertChosen(choices(page), organization);

  upstream.fail = true;
  try {
    assert.equal((await page.request.get(origin + "/v1/time-summary")).status(), 503);
    const readCount = upstream.reads.length;
    await page.reload();
    await selected(page).waitFor();
    assert.equal(await page.getByText(/接続(中|済み)/).count(), 0);
    assert.equal(upstream.reads.length, readCount);
  } finally {
    upstream.fail = false;
  }

  const peer = await page.context().newPage();
  await peer.goto(origin + "/?view=settings");
  await selected(peer).waitFor();
  await page.bringToFront();
  const beforeDisconnect = await holdResponse(page, url, "GET");
  await foreground(page, "focus");
  assert.equal(await beforeDisconnect.captured, 200);
  await peer.bringToFront();
  await chooseOption(choices(peer), noOrganization);
  await peer.getByRole("button", { name: "保存" }).press("Enter");
  await unselected(peer).waitFor();
  await page.bringToFront();
  assert.equal(await revalidate(page, "visibilitychange", url), 200);
  await unselected(page).waitFor();
  await beforeDisconnect.release();
  await assertChosen(choices(page), noOrganization);
  assert.ok(await unselected(page).isVisible());

  // Navigate away and return through history as well as the persisted-pageshow test above.
  await openPage(page, "ホーム");
  await headingFocused(page, "稼働の概要");
  await page.goBack();
  await unselected(page).waitFor();

  await chooseOption(choices(page), organization);
  const delayedSave = await holdResponse(page, url, "PUT");
  await save.press("Enter");
  assert.equal(await delayedSave.captured, 200);
  const beforeLogout = await holdResponse(page, url, "GET");
  await foreground(page, "focus");
  assert.equal(await beforeLogout.captured, 200);
  await peer.bringToFront();
  await logout(peer);
  await login(peer).waitFor();
  await page.bringToFront();
  assert.equal(await revalidate(page, "pageshow", url), 401);
  await login(page).waitFor();
  await beforeLogout.release();
  await delayedSave.release();
  assert.ok(await login(page).isVisible());
  assert.equal(await choices(page).count(), 0);
  assert.equal(await page.getByText("組織の選択を保存しました。").count(), 0);
  assert.equal((await page.request.get(url)).status(), 401);
}

export async function checkPendingSelection(page, { origin, holdMembership, env, restart }) {
  await openOwner(page, origin);
  const url = origin + "/v1/settings";
  const options = { headers: { Origin: origin } };
  const peer = await page.context().newPage();
  for (const winner of ["", organization]) {
    const initial = winner ? null : organization;
    assert.equal((await page.request.put(url, { ...options, data: { organizationId: initial } })).status(), 200);
    for (const tab of [page, peer]) {
      await tab.goto(origin + "/?view=settings");
      await choices(tab).waitFor();
    }
    const gate = holdMembership();
    const submit = tab => tab.getByRole("button", { name: "保存" }).press("Enter");
    const stale = page.waitForResponse(res => res.url() === url && res.request().method() === "PUT");
    try {
      await chooseOption(choices(page), otherOrganization);
      await submit(page);
      await gate.reached;
      await chooseOption(choices(peer), winner || noOrganization);
      await submit(peer);
      await peer.getByText("組織の選択を保存しました。").waitFor();
      assert.equal((await (await peer.request.get(url)).json()).organizationId, winner || null);
    } finally {
      gate.release();
    }
    assert.equal((await stale).status(), 409);
    await page.reload();
    await choices(page).waitFor();
    await assertChosen(choices(page), winner || noOrganization);
    assert.equal(JSON.parse(await readFile(env.SOLIDTIME_SELECTION_FILE, "utf8")), winner || null);
    await restart();
    assert.equal((await peer.request.get(url)).status(), 401);
    await peer.reload();
    await login(peer).press("Enter");
    await choices(peer).waitFor();
    await assertChosen(choices(peer), winner || noOrganization);
  }
}

export async function checkDraftRecovery(page, { origin, upstream, env }) {
  await openOwner(page, origin);
  const url = origin + "/v1/settings";
  const api = page.request;
  const save = id => api.put(url, { headers: { Origin: origin }, data: { organizationId: id } });
  const retry = page.getByRole("button", { name: "再試行" });
  async function interruptDraft(saved, choice) {
    assert.equal((await save(saved)).status(), 200);
    await page.reload();
    await chooseOption(choices(page), choice);
    await page.route(url, route => route.fulfill({ status: 503 }), { times: 1 });
    assert.equal(await revalidate(page, "focus", url), 503);
    await retry.waitFor();
    assert.equal(await choices(page).count(), 0);
  }
  async function recover(expected) {
    await retry.press("Enter");
    await choices(page).waitFor();
    await assertChosen(choices(page), expected || noOrganization);
  }
  await interruptDraft(organization, otherOrganization);
  await recover(otherOrganization);
  await interruptDraft(organization, otherOrganization);
  assert.equal((await save(null)).status(), 200);
  await recover("");
  await interruptDraft(null, organization);
  assert.equal((await save(otherOrganization)).status(), 200);
  await recover(otherOrganization);
  await interruptDraft(organization, otherOrganization);
  await page.route(url, async route => {
    const response = await route.fetch();
    return route.fulfill({ response, json: { organizationId: organization, organizations: [organization] } });
  }, { times: 1 });
  await recover(organization);
  await interruptDraft(organization, otherOrganization);
  const peer = await page.context().newPage();
  await peer.goto(origin + "/?view=settings");
  await logout(peer);
  await login(peer).waitFor();
  // The other tab is told about the logout. Its draft does not come back with a new session.
  await login(page).waitFor();
  await login(peer).press("Enter");
  await choices(peer).waitFor();
  assert.equal(await revalidate(page, "focus", url), 200);
  await assertChosen(choices(page), organization);
  await interruptDraft(organization, otherOrganization);
  await logout(peer);
  await login(peer).waitFor();
  await login(page).waitFor();
  try {
    upstream.subject = "example-other";
    await login(peer).press("Enter");
    await peer.getByText("このアカウントではログインできません。").waitFor();
    assert.equal(await revalidate(page, "focus", url), 401);
    await login(page).waitFor();
    assert.equal(await choices(page).count(), 0);
  } finally {
    upstream.subject = env.OIDC_OWNER_SUBJECT;
  }
}
