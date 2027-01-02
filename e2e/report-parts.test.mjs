import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { serveStatic } from "@hono/node-server/serve-static";
import { chromium } from "playwright-core";
import { chooseOption } from "../tests/controls.mjs";
import { foreground } from "../tests/foreground.mjs";
import { at, clientA, day, generationFixture, material, month, projectA, projectB, report } from "../packages/core-server/test/generation-fixture.mjs";
import { finish, split } from "../packages/core-server/test/parts-fixture.mjs";

function serve(app) {
  app.get("/", serveStatic({ root: "apps/web/dist", path: "index.html" }));
  app.get("/assets/*", serveStatic({ root: "apps/web/dist" }));
  return app;
}

for (const [width, colorScheme] of [[375, "dark"], [1280, "light"]]) {
  test(`the owner writes between the headings of the program at ${width}px`, { timeout: 120_000 }, async t => {
    const f = await generationFixture(t, { serve, reports: { finish, split } });
    await f.membership(projectB, { "2020-01-01": clientA });
    const entry = (n, project_id, from, to) => ({ id: `00000000-0000-4000-8000-00000000090${n}`, project_id, type: "work", billable: true, start: at(day, from), end: at(day, to), description: "架空の作業" });
    f.upstream.entries = [entry(1, projectA, "10:00", "11:30"), entry(2, projectB, "13:00", "15:00")];
    const pc = await f.device("机のPC");
    await f.assign("app-a", projectA);
    await f.assign("app-b", projectB);
    await pc.materials(material("r1", "一覧を直す"), material("r2", "帳票を直す", { workspace: "app-b" }));
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    t.after(() => browser.close());
    const context = await browser.newContext({ ignoreHTTPSErrors: true, colorScheme, viewport: { width, height: 900 }, locale: "ja-JP", reducedMotion: "reduce" });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    context.setDefaultTimeout(10_000);
    const page = await context.newPage();
    const button = name => page.getByRole("button", { name, exact: true, disabled: false });
    const shot = async name => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name);
      if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, `${name}-${width}-${colorScheme}.png`), fullPage: true });
    };
    await page.goto(f.origin + "/?view=settings");
    await button("ログイン").press("Enter");
    await page.getByLabel("組織", { exact: true }).waitFor();

    for (const period of [day, month]) await t.test(period === day ? "a day" : "a month", async () => {
      const id = await f.draft(clientA, period);
      assert.equal(await pc.result(await pc.claim(), { text: report("二つの案件を進めた\n\n[[P1]]\n一つ目を直した\n\n[[P2]]\n二つ目を直した") }), 204);
      await f.settled(clientA, period, id);
      const revisions = async () => (await (await f.act(clientA, period, id, "")).json()).revisions.map(row => ({ ...row, parts: row.division.parts }));
      const [{ body: original, parts }] = await revisions();
      const names = parts.filter(part => part.kind === "text").map(part => part.label);
      assert.equal(names.length, 5);
      const marks = text => text.match(/<!-- work .* -->|^##.*$/gm);

      await page.goto(f.origin + "/?view=report-drafts&client=" + clientA);
      await chooseOption(page.getByLabel("報告の種類"), period === day ? "日報" : "月報");
      await page.getByLabel("報告の対象月").press("Enter");
      await page.getByRole("option", { name: month }).click();
      if (period === day) await page.getByRole("textbox", { name: "報告の対象日" }).fill(day);
      await button("原本 1 を確認・編集").press("Enter");
      const editor = page.getByRole("region", { name: "報告書の確認" });
      const group = editor.getByRole("group", { name: "報告書本文（1 版）" });
      await group.waitFor();
      const field = name => editor.getByRole("textbox", { name, exact: true });
      assert.equal(await editor.getByRole("textbox").count(), 5);
      assert.deepEqual(await group.getByRole("heading", { level: 4 }).allInnerTexts(), parts.filter(part => part.kind === "fixed").map(part => part.label));
      assert.ok(!/<!--|##/.test(await editor.innerText() + await editor.locator("textarea").evaluateAll(all => all.map(area => area.value).join())));
      assert.equal(await field(names[1]).inputValue(), parts.find(part => part.label === names[1]).text);

      // Tab goes from one field to the next, and no field is a part of the program.
      await field(names[0]).focus();
      for (const name of names.slice(1)) {
        await page.keyboard.press("Tab");
        assert.ok(await field(name).evaluate(area => area === document.activeElement), name);
      }
      await page.keyboard.type("次の作業");
      await field(names[1]).fill("");
      await field(names[0]).fill("書き直した概要\n\n- <!-- 自分のメモ -->\n");
      await editor.getByText("未保存の変更があります。", { exact: false }).waitFor();
      assert.ok(await page.getByRole("button", { name: "この版を承認" }).isDisabled());
      await shot("report-parts-" + period.length);

      // What is not saved outlives a check of the settings.
      await foreground(page, "focus");
      await page.getByText("未保存の修正を復元しました。", { exact: false }).waitFor();
      assert.equal(await field(names[4]).inputValue(), "次の作業");

      // A line that reads like one of the program's is refused where it is, and nothing is lost.
      await field(names[2]).fill("次\n### DONE");
      await button("修正を保存").press("Enter");
      await editor.locator("[data-part]").filter({ has: page.getByRole("textbox", { name: names[2], exact: true }) }).getByText("プログラムが付ける印や見出しと同じ形の行があり", { exact: false }).waitFor();
      await page.waitForFunction(name => document.activeElement?.getAttribute("aria-label") === name, names[2]);
      assert.equal(await field(names[2]).inputValue(), "次\n### DONE");
      assert.equal(await field(names[4]).inputValue(), "次の作業");
      await shot("report-parts-refused-" + period.length);
      await field(names[2]).fill("次は帳票");
      let sent;
      page.once("request", request => { sent = request.postDataJSON(); });
      await button("修正を保存").press("Enter");
      await editor.getByRole("group", { name: "報告書本文（2 版）" }).waitFor();
      const texts = ["書き直した概要\n\n- <!-- 自分のメモ -->\n", "", "次は帳票", parts.find(part => part.label === names[3]).text, "次の作業"];
      assert.deepEqual(sent, { action: "saveTexts", revision: 1, approved: false, texts });
      const [, second] = await revisions();
      assert.deepEqual(second.parts.filter(part => part.kind === "text").map(part => part.text), texts);
      assert.deepEqual(marks(second.body), marks(original));

      await editor.getByText("画面に出していない提出用の印も入ります。", { exact: false }).waitFor();
      await button("この版を承認").press("Enter");
      await editor.getByText("本文 2 版　承認済み", { exact: true }).waitFor();
      const [download] = await Promise.all([page.waitForEvent("download"), button("Markdownを出力").press("Enter")]);
      assert.equal(await readFile(await download.path(), "utf8"), second.body);

      // The history shows each revision in the same way, without fields.
      await editor.locator("summary").press("Enter");
      const first = editor.getByRole("listitem").first();
      assert.deepEqual(await first.getByRole("heading", { level: 4 }).allInnerTexts(), parts.filter(part => part.kind === "fixed").map(part => part.label));
      assert.equal(await first.getByRole("textbox").count(), 0);
      assert.ok(!(await editor.getByRole("list").innerText()).includes("<!-- work"));
      await shot("report-parts-history-" + period.length);

      // Saved elsewhere in the meantime: the texts go below, readable and without the marks.
      await field(names[0]).fill("間に合わなかった概要");
      const elsewhere = await f.act(clientA, period, id, "", { action: "saveTexts", revision: 2, approved: true, texts: texts.with(0, "別の画面の概要") });
      assert.equal(elsewhere.status, 204);
      await button("修正を保存").press("Enter");
      const label = `架空A社　${period}　原本 1`;
      const refused = page.getByRole("group", { name: label, exact: true });
      await refused.getByText("間に合わなかった概要").waitFor();
      assert.equal(await refused.getByRole("heading", { level: 4 }).count(), 6);
      await shot("report-parts-kept-" + period.length);
      await button("文をコピー").press("Enter");
      await page.getByText("コピーしました").waitFor();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      assert.ok(copied.replaceAll("\r\n", "\n").startsWith("間に合わなかった概要\n" + parts.find(part => part.kind === "fixed").label + "\nDONE\n"));
      assert.ok(!copied.includes("<!-- work"));
      await button("この文を破棄").press("Enter");

      // If the extension cannot tell the parts apart, that is said, and all that is saved is one field.
      f.offered.split = () => ({ parts: [] });
      await button("下書きの履歴を更新").press("Enter");
      await button("原本 1 を確認・編集").press("Enter");
      await editor.getByText("書式を読み取れません", { exact: true }).waitFor();
      const third = (await revisions()).at(-1), all = editor.getByRole("textbox", { name: "報告書本文（3 版）", exact: true });
      assert.equal(await editor.getByRole("textbox").count(), 1);
      assert.equal(await all.inputValue(), third.body);
      assert.ok(await page.getByRole("button", { name: "この版を承認" }).isDisabled());
      assert.ok(await page.getByRole("button", { name: "Markdownを出力" }).isDisabled());
      await editor.locator("summary").press("Enter");
      assert.equal(await editor.getByText("書式を読み取れません。提出に使う印も含めて、保存した形のまま表示しています。").count(), 3);
      await shot("report-parts-unreadable-" + period.length);
      await all.fill(third.body + "追記");
      await button("修正を保存").press("Enter");
      await editor.getByText("本文 4 版　未承認", { exact: true }).waitFor();

      // It breaks while the page is open: the approval is refused with the reason.
      f.offered.split = split;
      await button("下書きの履歴を更新").press("Enter");
      await field(names[0]).waitFor();
      f.offered.split = () => { throw new Error("架空の障害"); };
      await button("この版を承認").press("Enter");
      await editor.getByText("書式を読み取れないため、承認も出力もしていません。", { exact: false }).waitFor();
      assert.equal((await revisions()).at(-1).approvedAt, null);
      f.offered.split = split;
    });
  });
}
