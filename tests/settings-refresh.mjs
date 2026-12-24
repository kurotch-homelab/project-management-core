import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { organization, otherOrganization } from "../packages/core-server/test/owner-fixture.ts";

const choices = page => page.getByRole("combobox", { name: "接続する組織" });
const logout = page => page.getByRole("button", { name: "ログアウト" });
const login = page => page.getByRole("button", { name: "ログイン", exact: true });
const selected = page => page.getByText("solidtime · 組織を設定済み");
const unselected = page => page.getByText("solidtime · 組織未設定");

async function openOwner(page, origin) {
  await page.goto(origin + "/?view=settings");
  await login(page).press("Enter");
  await choices(page).waitFor();
  await unselected(page).waitFor();
}

// Chromium headless may keep multiple pages visible. Dispatch the lifecycle event
// explicitly so each revalidation path is exercised independently of the compositor.
async function foreground(page, event) {
  await page.evaluate(type => {
    if (type === "pageshow") window.dispatchEvent(new PageTransitionEvent(type, { persisted: true }));
    else if (type === "visibilitychange") document.dispatchEvent(new Event(type));
    else window.dispatchEvent(new Event(type));
  }, event);
}

async function settle(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function revalidate(page, event, url) {
  const [response] = await Promise.all([
    page.waitForResponse(res => res.url() === url && res.request().method() === "GET"),
    foreground(page, event),
  ]);
  await response.finished();
  await settle(page);
  return response.status();
}

// Keep the real request, cookies and response. Delay delivery to React only
// after the server has completed the request and sent its entire body.
async function holdResponse(page, url, method) {
  await page.evaluate(({ url, method }) => {
    const releases = window.settingsTestResponses ??= new Map();
    const gate = Promise.withResolvers();
    const hold = { release: gate.resolve, status: 0 };
    releases.set(method, hold);
    const original = window.fetch;
    window.fetch = async (resource, init) => {
      const href = new URL(resource instanceof Request ? resource.url : resource, location.href).href;
      const verb = init?.method ?? (resource instanceof Request ? resource.method : "GET");
      if (href !== url || verb !== method) return original(resource, init);
      window.fetch = original;
      const response = await original(resource, init);
      await response.clone().arrayBuffer();
      hold.status = response.status;
      await gate.promise;
      return response;
    };
  }, { url, method });
  return {
    captured: page.waitForFunction(method => window.settingsTestResponses.get(method).status, method)
      .then(handle => handle.jsonValue()),
    async release() {
      await page.evaluate(method => {
        window.settingsTestResponses.get(method).release();
        window.settingsTestResponses.delete(method);
      }, method);
      await settle(page);
    },
  };
}

export async function checkSettingsErrors(page, { origin }) {
  await openOwner(page, origin);
  const url = origin + "/v1/settings";
  const retry = page.getByRole("button", { name: "再試行" });
  await choices(page).selectOption(organization);
  await page.route(url, route => route.fulfill({ status: 503 }), { times: 1 });
  await page.reload();
  await retry.waitFor();
  assert.ok(await logout(page).isEnabled());
  assert.equal(await choices(page).count(), 0);

  await page.route(url, route => route.abort("failed"), { times: 1 });
  await Promise.all([page.waitForEvent("requestfailed", req => req.url() === url), retry.press("Enter")]);
  await retry.press("Enter");
  await unselected(page).waitFor();
  assert.equal(await choices(page).inputValue(), "");

  await page.route(url, route => route.fulfill({ status: 503 }), { times: 1 });
  assert.equal(await revalidate(page, "focus", url), 503);
  await retry.waitFor();
  await page.route(origin + "/auth/logout", route => route.fulfill({ status: 503 }), { times: 1 });
  await logout(page).press("Enter");
  await page.getByText("ログアウトできません。再度お試しください。").waitFor();
  assert.ok(await retry.isEnabled());
  const beforeLogout = await holdResponse(page, url, "GET");
  await foreground(page, "focus");
  assert.equal(await beforeLogout.captured, 200);
  await logout(page).press("Enter");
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
  await choices(page).selectOption(organization);
  assert.equal(await revalidate(page, "focus", url), 200);
  assert.equal(await choices(page).inputValue(), organization);
  assert.ok(await save.isEnabled());

  const beforeSave = await holdResponse(page, url, "GET");
  await foreground(page, "pageshow");
  assert.equal(await beforeSave.captured, 200);
  await save.press("Enter");
  await selected(page).waitFor();
  await beforeSave.release();
  assert.ok(await selected(page).isVisible());
  assert.equal(await choices(page).inputValue(), organization);

  upstream.fail = true;
  try {
    assert.equal((await page.request.get(origin + "/v1/time-summary")).status(), 503);
    const readCount = upstream.reads.length;
    await page.reload();
    await selected(page).waitFor();
    assert.equal(await page.getByText("solidtime · 接続中").count(), 0);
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
  await choices(peer).selectOption("");
  await peer.getByRole("button", { name: "保存" }).press("Enter");
  await unselected(peer).waitFor();
  await page.bringToFront();
  assert.equal(await revalidate(page, "visibilitychange", url), 200);
  await unselected(page).waitFor();
  await beforeDisconnect.release();
  assert.equal(await choices(page).inputValue(), "");
  assert.ok(await unselected(page).isVisible());

  // Navigate away and return through history as well as the persisted-pageshow test above.
  await page.getByRole("link", { name: "ホームに戻る" }).press("Enter");
  await page.getByRole("link", { name: "接続設定" }).waitFor();
  await page.goBack();
  await unselected(page).waitFor();

  await choices(page).selectOption(organization);
  const delayedSave = await holdResponse(page, url, "PUT");
  await save.press("Enter");
  assert.equal(await delayedSave.captured, 200);
  const beforeLogout = await holdResponse(page, url, "GET");
  await foreground(page, "focus");
  assert.equal(await beforeLogout.captured, 200);
  await peer.bringToFront();
  await logout(peer).press("Enter");
  await login(peer).waitFor();
  await page.bringToFront();
  assert.equal(await revalidate(page, "pageshow", url), 401);
  await login(page).waitFor();
  await beforeLogout.release();
  await delayedSave.release();
  assert.ok(await login(page).isVisible());
  assert.equal(await choices(page).count(), 0);
  assert.equal(await page.getByText("接続設定を保存しました。").count(), 0);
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
      await choices(page).selectOption(otherOrganization);
      await submit(page);
      await gate.reached;
      await choices(peer).selectOption(winner);
      await submit(peer);
      await peer.getByText("接続設定を保存しました。").waitFor();
      assert.equal((await (await peer.request.get(url)).json()).organizationId, winner || null);
    } finally {
      gate.release();
    }
    assert.equal((await stale).status(), 409);
    await page.reload();
    await choices(page).waitFor();
    assert.equal(await choices(page).inputValue(), winner);
    assert.equal(JSON.parse(await readFile(env.SOLIDTIME_SELECTION_FILE, "utf8")), winner || null);
    await restart();
    assert.equal((await peer.request.get(url)).status(), 401);
    await peer.reload();
    await login(peer).press("Enter");
    await choices(peer).waitFor();
    assert.equal(await choices(peer).inputValue(), winner);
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
    await choices(page).selectOption(choice);
    await page.route(url, route => route.fulfill({ status: 503 }), { times: 1 });
    assert.equal(await revalidate(page, "focus", url), 503);
    await retry.waitFor();
    assert.equal(await choices(page).count(), 0);
  }
  async function recover(expected) {
    await retry.press("Enter");
    await choices(page).waitFor();
    assert.equal(await choices(page).inputValue(), expected);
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
  await logout(peer).press("Enter");
  await login(peer).waitFor();
  await login(peer).press("Enter");
  await choices(peer).waitFor();
  await recover(organization);
  await interruptDraft(organization, otherOrganization);
  await logout(peer).press("Enter");
  await login(peer).waitFor();
  try {
    upstream.subject = "example-other";
    await login(peer).press("Enter");
    await peer.getByText("このアカウントではログインできません。").waitFor();
    await retry.press("Enter");
    await login(page).waitFor();
    assert.equal(await choices(page).count(), 0);
  } finally {
    upstream.subject = env.OIDC_OWNER_SUBJECT;
  }
}
