import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { colorScheme, contextFor, socket, startDemo, width } from "./http-demo.fixture.mjs";
import summary from "../spec/v1/examples/summary/response.json" with { type: "json" };
import unconnected from "../spec/v1/examples/summary/unconnected.json" with { type: "json" };
import december from "../spec/v1/examples/contracts/response.json" with { type: "json" };
import states from "../spec/v1/examples/contracts/states.json" with { type: "json" };
import update from "../spec/v1/examples/contracts/update.json" with { type: "json" };
import saved from "../spec/v1/examples/contracts/saved.json" with { type: "json" };
import { button, company, dialog } from "../tests/work-contracts.mjs";
import { checkProjectHistory } from "../tests/project-history.mjs";

const summaryPath = "/v1/time-summary";
const contractsPath = "/v1/monthly-contracts";
const monthPath = contractsPath + "?month=2025-12";
const nextMonthPath = contractsPath + "?month=2026-01";

function databaseRows() {
  const sql = `SELECT client_id, month, minimum_seconds, maximum_seconds, version
    FROM public.monthly_contracts ORDER BY client_id, month`;
  return execFileSync("psql", ["-XAt", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", "5432",
    "-U", "summary_demo", "-d", "summary_demo", "-c", sql], { encoding: "utf8" }).trim().split("\n");
}

async function home(page, origin, navigate, expected) {
  const [time, month] = await Promise.all([
    page.waitForResponse(origin + summaryPath), page.waitForResponse(origin + monthPath), navigate(),
  ]);
  assert.deepEqual(await time.json(), summary);
  assert.deepEqual(await month.json(), expected);
  const editScope = await month.headerValue("Contract-Edit-Scope");
  assert.match(editScope, /^[0-9a-f]{64}$/);
  for (const [period, hours, rate] of [["今日", "8h", "88.9%"], ["今週", "17h", "27%"], ["今月", "120h", "43%"]]) {
    await button(page, `${period}の実績 ${hours}`).waitFor();
    await page.getByRole("region", { name: period }).getByText(rate, { exact: true }).waitFor();
  }
  const a = button(page, "A社の案件内訳");
  await a.getByText(expected.clients[0].forecast.status === "within" ? "契約内" : "3h不足見込み").waitFor();
  await a.getByText("実績 28h").waitFor();
  const b = button(page, "B社の案件内訳");
  await b.getByText("3h超過見込み").waitFor();
  await b.getByText("実績 16h").waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  return editScope;
}

async function checkJapaneseFont(page) {
  if (process.platform !== "linux") return;
  const families = execFileSync("fc-list", ["-f", "%{family}\\n", ":lang=ja"], { encoding: "utf8" })
    .split(/[,\n]/).map(name => name.trim());
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("DOM.enable");
    await session.send("CSS.enable");
    const { root } = await session.send("DOM.getDocument");
    const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector: ".app-header" });
    const { fonts } = await session.send("CSS.getPlatformFontsForNode", { nodeId });
    const japanese = fonts.find(font => font.glyphCount > 0 && families.includes(font.familyName));
    assert.ok(japanese, "the Japanese heading uses an installed Japanese font");
    return japanese.familyName;
  } finally {
    await session.detach();
  }
}

async function editA(page) {
  await button(page, "A社の内訳").press("Enter");
  const detail = dialog(page, "A社 · 2025-12 の内訳");
  await button(detail, "月別契約を編集").press("Enter");
  const editor = dialog(page, "A社 · 2025-12 の契約編集");
  await editor.getByText("編集元の版 1").waitFor();
  assert.equal(await editor.getByLabel("下限（時間）").inputValue(), "40");
  assert.equal(await editor.getByLabel("上限（時間）").inputValue(), "60");
  assert.ok(await editor.evaluate(el => el.scrollWidth <= el.clientWidth));
  return editor;
}

async function putFromEditor(page, editor, origin, expectedChange, expectedStatus) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + contractsPath && r.request().method() === "PUT"),
    button(editor, "契約を保存").press("Enter"),
  ]);
  assert.deepEqual(response.request().postDataJSON(), expectedChange);
  assert.equal(response.status(), expectedStatus);
  return response;
}

test(`HTTP contract demo at ${width}px (${colorScheme})`, { timeout: 90_000 }, async t => {
  const { browser, context, origin, holdRead } = await startDemo(t);
  const page = await context.newPage();

  const editScope = await home(page, origin, () => page.goto(origin), december);
  assert.equal(page.url(), origin + "/demo");
  const [projectRead] = await Promise.all([
    page.waitForResponse(origin + "/v1/projects"),
    page.getByRole("link", { name: "案件の所属を開く" }).press("Enter"),
  ]);
  assert.equal(projectRead.status(), 503);
  await page.getByText("案件の読み取り元が未接続です。").waitFor();
  await home(page, origin, () => page.getByRole("link", { name: "ホームへ戻る" }).click(), december);
  assert.equal(page.url(), origin + "/demo");
  const font = await checkJapaneseFont(page);
  t.diagnostic(`Chromium ${browser.version()}${font ? ", " + font : ""}`);
  const beforeRows = databaseRows();
  const januaryBefore = await (await page.request.get(origin + nextMonthPath)).json();
  await button(page, "今週の実績 17h").press("Enter");
  await dialog(page, "今週の実績内訳").getByText("合計 17h").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "要調整を開く" }).press("Enter");
  const filter = page.getByRole("checkbox", { name: "要調整" });
  assert.ok(await filter.isChecked());
  const editor = await editA(page);
  const peer = await context.newPage();
  await peer.goto(page.url());
  const stale = await editA(peer);
  await stale.getByLabel("下限（時間）").fill("38");

  const held = holdRead(monthPath);
  await editor.getByLabel("下限（時間）").fill("37");
  const stored = await putFromEditor(page, editor, origin, update, 200);
  assert.deepEqual(await stored.json(), saved);
  assert.equal(await stored.request().headerValue("Contract-Edit-Scope"), editScope);
  const detail = dialog(page, "A社 · 2025-12 の内訳");
  assert.equal(await held.captured, 200);
  await editor.waitFor({ state: "detached" });
  const edit = button(detail, "月別契約を編集");
  assert.ok(await edit.isDisabled(), "version 1 must not reopen after the version 2 PUT");
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "detached" });
  const trigger = button(page, "A社の内訳");
  assert.ok(await trigger.evaluate(el => el === document.activeElement));
  held.deliver();
  await trigger.waitFor({ state: "detached" });
  const heading = page.getByRole("heading", { name: "クライアント別の稼働" });
  await page.waitForFunction(el => el === document.activeElement, await heading.elementHandle());
  assert.ok(await filter.isChecked());
  assert.equal(await company(page, "A社").count(), 0);
  await company(page, "B社").getByText("3h超過見込み").waitFor();
  assert.ok(beforeRows.includes("a|2025-12|144000|216000|1"));
  const expectedRows = beforeRows.map(row => row.startsWith("a|2025-12|") ? "a|2025-12|133200|216000|2" : row);
  assert.deepEqual(databaseRows(), expectedRows);

  const after = structuredClone(december);
  Object.assign(after.clients[0], {
    contract: saved, neededToMinimumSeconds: 9 * 3600,
    forecast: { status: "within", seconds: 37 * 3600, differenceSeconds: 0 },
  });
  await home(page, origin, () => page.getByRole("link", { name: "ホームに戻る" }).click(), after);
  await home(page, origin, () => page.reload(), after);
  const fresh = await (await contextFor(browser, t, origin)).newPage();
  await home(fresh, origin, () => fresh.goto(origin + "/demo"), after);
  await fresh.getByRole("link", { name: "稼働一覧を開く" }).click();
  const [januaryAfter] = await Promise.all([
    fresh.waitForResponse(origin + nextMonthPath), fresh.getByLabel("対象月").fill("2026-01"),
  ]);
  assert.deepEqual(await januaryAfter.json(), januaryBefore);
  const janA = company(fresh, "A社");
  await janA.getByText("0h", { exact: true }).waitFor();
  await janA.getByText("予測準備中").first().waitFor();
  await janA.getByText("契約未設定").waitFor();

  const staleChange = { ...update, minimumSeconds: 38 * 3600 };
  const conflict = await putFromEditor(peer, stale, origin, staleChange, 409);
  assert.deepEqual(await conflict.json(), { code: "versionConflict" });
  assert.deepEqual(databaseRows(), expectedRows);
  const latest = button(stale, "最新版を読み直す");
  await peer.route(origin + monthPath, r => r.fulfill({ status: 503 }), { times: 1 });
  await latest.press("Enter");
  const readError = stale.getByText("最新の契約を取得できません。編集中の値を保持しています。");
  await readError.waitFor();
  assert.equal(await stale.getByLabel("下限（時間）").inputValue(), "38");
  assert.ok(await button(stale, "契約を保存").isDisabled());
  await button(stale, "再試行").press("Enter");
  await readError.waitFor({ state: "detached" });
  assert.equal(await stale.getByLabel("下限（時間）").inputValue(), "38");
  await latest.press("Enter");
  await stale.waitFor({ state: "detached" });
  const peerDetail = dialog(peer, "A社 · 2025-12 の内訳");
  await button(peerDetail, "月別契約を編集").press("Enter");
  await stale.getByText("編集元の版 2").waitFor();
  assert.equal(await stale.getByLabel("下限（時間）").inputValue(), "37");
  // A failed PUT keeps the editor open. A retry uses the reviewed version.
  await peer.route(origin + contractsPath, r => r.fulfill({ status: 503 }), { times: 1 });
  await putFromEditor(peer, stale, origin, saved, 503);
  await stale.getByText("契約を保存できません。再度保存してください。").waitFor();
  assert.equal(await stale.getByLabel("下限（時間）").inputValue(), "37");
  assert.deepEqual(databaseRows(), expectedRows);
  const retry = await putFromEditor(peer, stale, origin, saved, 200);
  assert.deepEqual(await retry.json(), { ...saved, version: 3 });
  assert.deepEqual(databaseRows(), expectedRows.map(row => row.replace("a|2025-12|133200|216000|2", "a|2025-12|133200|216000|3")));

  await t.test("failed reads, unconnected device, unavailable work and confirmed zero", async () => {
    await fresh.route(origin + summaryPath, r => r.fulfill({ status: 503 }), { times: 1 });
    await fresh.goto(origin + "/demo");
    await fresh.getByText("稼働時間を取得できません。").waitFor();
    assert.equal(await button(fresh, "今日の実績 8h").count(), 0);
    const partial = structuredClone(unconnected);
    partial.periods.week.actual = { status: "unavailable", seconds: null, breakdown: null };
    partial.periods.week.candidates = { status: "unavailable", seconds: null };
    await fresh.route(origin + summaryPath, r => r.fulfill({ json: partial }), { times: 1 });
    await fresh.route(origin + monthPath, r => r.fulfill({ status: 503 }), { times: 1 });
    await button(fresh, "再試行").press("Enter");
    await fresh.getByText("月別契約を取得できません。").waitFor();
    assert.equal(await button(fresh, "A社の案件内訳").count(), 0);
    await fresh.route(origin + monthPath, r => r.fulfill({ json: states, headers: { "Contract-Edit-Scope": editScope } }), { times: 1 });
    await button(fresh, "再試行").press("Enter");
    const today = fresh.getByRole("region", { name: "今日" });
    await button(today, "今日の実績 0h").waitFor();
    await today.getByText("0%", { exact: true }).waitFor();
    await today.getByText("未接続").waitFor();
    const week = fresh.getByRole("region", { name: "今週" });
    await button(week, "今週の実績 取得できません").waitFor();
    await week.getByText("稼働率 取得できません").waitFor();
    await week.getByText("未登録 取得できません").waitFor();
    await button(fresh, "A社の案件内訳").getByText("予測準備中").first().waitFor();
    await button(fresh, "B社の案件内訳").getByText("取得できません").first().waitFor();
  });
});

test(`the projects demo and HTTP contract demo keep their own navigation at ${width}px (${colorScheme})`, async t => {
  const { context, origin } = await startDemo(t, { projects: true });
  const page = await context.newPage();
  const summaries = [];
  page.on("request", req => {
    if (req.url() === origin + summaryPath || req.url().startsWith(origin + contractsPath)) summaries.push(req.url());
  });
  await checkProjectHistory(page, origin);
  assert.deepEqual(summaries, [], "the browser-only home reads its local example");
  await page.goto(origin + "/demo");
  await button(page, "今月の実績 120h").waitFor();
  const [directory] = await Promise.all([
    page.waitForResponse(origin + "/v1/projects"),
    page.getByRole("link", { name: "案件の所属を開く" }).press("Enter"),
  ]);
  assert.equal(directory.status(), 200);
  await page.getByText("2025-12-20 から 終了日なし　B社（b）", { exact: true }).waitFor();
  await page.getByRole("link", { name: "ホームへ戻る" }).press("Enter");
  await button(page, "今月の実績 120h").waitFor();
  assert.equal(page.url(), origin + "/demo");
  assert.equal(await page.getByRole("link", { name: "接続設定" }).count(), 0);
});
