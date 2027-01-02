import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { serveStatic } from "@hono/node-server/serve-static";
import { chromium } from "playwright-core";
import { chooseOption } from "../tests/controls.mjs";
import { foreground } from "../tests/foreground.mjs";
import { at, clientA, day, generationFixture, material, month, projectA, projectB, report } from "../packages/core-server/test/generation-fixture.mjs";
import { finish, split, write } from "../packages/core-server/test/fields-fixture.mjs";

function serve(app) {
  app.get("/", serveStatic({ root: "apps/web/dist", path: "index.html" }));
  app.get("/assets/*", serveStatic({ root: "apps/web/dist" }));
  return app;
}
const A = "Example project A", B = "B社の案件", list = "作業一覧（提出先には送りません）";
/** What a screen reader says after the name of a control. */
const description = control => control.evaluate(element => (element.getAttribute("aria-describedby") ?? "").split(" ").map(id => document.getElementById(id)?.textContent ?? "").join(" "));

for (const [width, colorScheme] of [[375, "dark"], [1280, "light"]]) {
  test(`each text has the field that suits it at ${width}px`, { timeout: 120_000 }, async t => {
    const f = await generationFixture(t, { serve, reports: { finish, split, write } });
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
    const focused = control => control.evaluate(element => element === document.activeElement);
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
      const textsOf = revision => revision.parts.filter(part => part.kind === "text").map(part => part.text);
      async function open() {
        await page.goto(f.origin + "/?view=report-drafts&client=" + clientA);
        await chooseOption(page.getByLabel("報告の種類"), period === day ? "日報" : "月報");
        await page.getByLabel("報告の対象月").press("Enter");
        await page.getByRole("option", { name: month }).click();
        if (period === day) await page.getByRole("textbox", { name: "報告の対象日" }).fill(day);
        await button("原本 1 を確認・編集").press("Enter");
        await editor.getByRole("group").first().waitFor();
      }
      const editor = page.getByRole("region", { name: "報告書の確認" });
      const field = name => editor.getByRole("textbox", { name, exact: true });
      const place = project => editor.getByLabel(`${project} の 場所`, { exact: true }).first();
      const section = name => editor.getByRole("button", { name, exact: true }).and(page.locator("[aria-expanded]"));
      await open();

      // Names, rules and kinds of the fields, as they are read out.
      assert.equal((await place(A).innerText()).trim(), "リモート");
      assert.match(await description(field("概要")), /全体を短くまとめます。/);
      assert.match(await description(field(`${A} の 期日`)), /作業日より後の日付を書きます。/);
      assert.deepEqual(await editor.getByRole("heading", { level: 4 }).allInnerTexts(), [B, A]);
      assert.ok(await focusable(editor, `${A} の DONE`));
      async function focusable(root, name) { const control = root.getByRole("textbox", { name, exact: true }); await control.focus(); return focused(control); }

      // An empty list takes one line until it is opened.
      const folded = section(list).first();
      assert.equal(await folded.getAttribute("aria-expanded"), "false");
      assert.equal(await field(`${B} の ${list}`).isVisible(), false);
      await shot("report-fields-" + period.length);
      await folded.press("Enter");
      await field(`${B} の ${list}`).fill("細かい作業");

      // Choosing and dating work with the keyboard alone.
      await chooseOption(place(A), "出社");
      const due = field(`${A} の 期日`);
      await due.focus();
      await page.keyboard.type(day.slice(0, 4) + day.slice(5, 7));
      await page.keyboard.press("Tab");
      // The field completes a month to its first day, which is before the work.
      assert.equal(await due.inputValue(), month + "-01");
      await button("修正を保存").press("Enter");
      await editor.getByText(day + " 以降の日付にしてください。").waitFor();
      await page.waitForFunction(name => document.activeElement?.getAttribute("aria-label") === name, `${A} の 期日`);
      assert.match(await description(due), /以降の日付にしてください。.*作業日より後の日付を書きます。/);
      assert.equal(await due.getAttribute("aria-invalid"), "true");
      assert.equal((await revisions()).length, 1, "a date outside the limits is not sent");

      // The extension has the last word, also on a date that suits the field. A folded project opens for it.
      await due.fill(day);
      await section(A).press("Enter");
      assert.equal(await due.isVisible(), false);
      await button("修正を保存").press("Enter");
      await editor.getByText("作業日より後の日付を選んでください。").waitFor();
      await page.waitForFunction(name => document.activeElement?.getAttribute("aria-label") === name, `${A} の 期日`);
      await shot("report-fields-error-" + period.length);

      // What is not saved, and what is open, outlive a check of the settings.
      const later = new Date(Date.parse(day) + 864e5).toISOString().slice(0, 10);
      await due.fill(later);
      await section(B).press("Enter");
      await foreground(page, "focus");
      await page.getByText("未保存の修正を復元しました。", { exact: false }).waitFor();
      assert.equal(await due.inputValue(), later);
      assert.equal((await place(A).innerText()).trim(), "出社");
      assert.equal(await section(B).getAttribute("aria-expanded"), "false");

      // From the list of headings to a project, and everything folded and opened at once.
      // The pointer rests where an option was chosen and would highlight what opens below it.
      await page.mouse.move(0, 0);
      await button("見出しへ移動").press("Enter");
      await page.getByRole("menuitem", { name: B, exact: true }).waitFor();
      await page.keyboard.press("Enter");
      await page.waitForFunction(name => document.activeElement?.getAttribute("aria-label") === name, B);
      assert.equal(await section(B).getAttribute("aria-expanded"), "true");
      await page.keyboard.press("Tab");
      assert.ok(await focused(section(B)));
      assert.equal(await field(`${B} の ${list}`).inputValue(), "細かい作業");
      await button("すべて畳む").press("Enter");
      assert.deepEqual([await section(A).getAttribute("aria-expanded"), await section(B).getAttribute("aria-expanded")], ["false", "false"]);
      await button("すべて開く").press("Enter");
      let sent;
      page.once("request", request => { sent = request.postDataJSON(); });
      await button("修正を保存").press("Enter");
      await editor.getByText("本文 2 版　未承認", { exact: true }).waitFor();
      const before = textsOf((await revisions())[0]);
      const texts = before.with(4, "細かい作業").with(5, "office").with(6, later);
      assert.deepEqual(sent, { action: "saveTexts", revision: 1, approved: false, texts });
      assert.deepEqual(textsOf((await revisions())[1]), texts);

      // A value of an earlier time is kept and can be put right. It does not stop other changes, but it stops the approval.
      const { body } = (await revisions())[1];
      assert.equal((await f.act(clientA, period, id, "", { action: "save", revision: 2, approved: false, body: body.replace("\noffice\n", "\n自宅\n").replace(later, "来週") })).status, 204);
      await open();
      const old = field(`${A} の 場所`), oldDate = field(`${A} の 期日`);
      assert.deepEqual([await old.inputValue(), await oldDate.inputValue()], ["自宅", "来週"]);
      assert.match(await description(old), /場所を選んでください。.*remote（リモート）、office（出社）/);
      assert.match(await description(oldDate), /日付は 2026-01-31 の形で、実在する日を入力してください。.*作業日より後の日付を書きます。/);
      await shot("report-fields-old-" + period.length);
      // Nothing that the owner writes is taken for a part of the program.
      const mark = body.match(/<!-- work .* -->/)[0], words = `# 直した概要\n### 場所\n${mark}\n\n  字下げ`;
      await field("概要").fill(words);
      await button("修正を保存").press("Enter");
      await editor.getByText("本文 4 版　未承認", { exact: true }).waitFor();
      assert.equal(await field("概要").inputValue(), words);
      assert.equal(await old.inputValue(), "自宅");
      await section(A).press("Enter");
      await button("この版を承認").press("Enter");
      await page.waitForFunction(name => document.activeElement?.getAttribute("aria-label") === name, `${A} の 場所`);
      assert.equal(await page.getByRole("dialog").count(), 0);
      await old.pressSequentially("x");
      assert.ok(await focused(old), "the control stays while its text changes");
      await old.fill("remote");
      assert.ok(await focused(old));
      await oldDate.fill(later);
      await button("修正を保存").press("Enter");
      await editor.getByText("本文 5 版　未承認", { exact: true }).waitFor();
      assert.equal((await place(A).innerText()).trim(), "リモート");
      await button("この版を承認").press("Enter");
      await editor.getByText("本文 5 版　承認済み", { exact: true }).waitFor();

      const [download] = await Promise.all([page.waitForEvent("download"), button("Markdownを出力").press("Enter")]);
      const file = await readFile(await download.path(), "utf8");
      assert.ok(file.startsWith(words + "\n## ") && !file.includes("<!-- line -->"), file);
      assert.equal(file.match(/^<!-- work .* -->$/gm).length, body.match(/^<!-- work .* -->$/gm).length + 1);

      // The history and a text that was not accepted read the same way.
      await editor.locator("summary").press("Enter");
      assert.ok((await editor.getByRole("listitem").nth(4).innerText()).includes("### 場所"));
      assert.ok(!(await editor.innerText()).includes("<!-- line -->"));
      const second = editor.getByRole("listitem").nth(1);
      await second.getByText("出社", { exact: true }).waitFor();
      assert.deepEqual(await second.getByRole("heading", { level: 4 }).allInnerTexts(), [B, A]);
      assert.equal(await second.getByText("office").count(), 0);
      await editor.getByRole("listitem").nth(2).getByText("自宅", { exact: true }).waitFor();
      await shot("report-fields-history-" + period.length);
      await chooseOption(place(A), "出社");
      assert.equal((await f.act(clientA, period, id, "", { action: "saveTexts", revision: 5, approved: true, texts: textsOf((await revisions())[4]).with(0, "別の画面の概要") })).status, 204);
      await button("修正を保存").press("Enter");
      const refused = page.getByRole("group", { name: `架空A社　${period}　原本 1`, exact: true });
      await refused.getByText("出社", { exact: true }).waitFor();
      await shot("report-fields-kept-" + period.length);
      await button("文をコピー").press("Enter");
      await page.getByText("コピーしました").waitFor();
      const copied = (await page.evaluate(() => navigator.clipboard.readText())).replaceAll("\r\n", "\n");
      assert.ok(copied.includes(`${A}\n場所\n出社\n期日\n${later}\nDONE\n`), copied);
      await button("この文を破棄").press("Enter");
    });
  });
}
