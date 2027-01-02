import assert from "node:assert/strict";
import test from "node:test";
import { projectFixture } from "./owner-project-fixture.mjs";
import { clientId, organization, projectId } from "../packages/core-server/test/owner-fixture.ts";

const seconds = 60;
const intervals = Array.from({ length: 45 }, (_, index) => {
  const start = Date.UTC(2025, 11, 24, 11) - index * 600_000;
  const at = time => new Date(time).toISOString().replace(".000Z", "Z");
  return { start: at(start), end: at(start + seconds * 1000), seconds,
    workspaces: [], projectId: null, allocated: false, open: false };
});

test("long candidate lists open in steps and unconfirmed registrations carry names", { timeout: 60_000 }, async t => {
  const fixture = await projectFixture(t);
  const { origin, upstream } = fixture;
  upstream.clients[0].name = "A社";
  for (const [width, scheme] of [[375, "dark"], [1280, "light"]]) {
    await t.test(`${width}px (${scheme})`, async t => {
      const owner = await fixture.session(width, scheme);
      t.after(() => owner.context.close());
      await owner.select(organization);
      const page = owner.settings;
      const { scope } = await (await owner.get("/v1/projects")).json();
      // The real summary, with an invented report of a connected device.
      await page.route("**/v1/time-summary?include=candidates", async route => {
        const response = await route.fetch();
        const summary = await response.json();
        summary.candidateReport = { context: summary.context, status: "available", devices: [], periods: Object.fromEntries(
          Object.entries(summary.periods).map(([key, { startDate, endDateExclusive }]) =>
            [key, { startDate, endDateExclusive, seconds: intervals.length * seconds, intervals }])) };
        await route.fulfill({ response, json: summary });
      });
      await page.route("**/v1/registration", route => route.fulfill({ json: { enabled: true, scope,
        pending: [{ start: intervals[0].start, end: intervals[0].end, clientId, projectId }] } }));

      await page.goto(origin + "/?view=candidates");
      const rows = page.getByRole("button", { name: /の候補 1分$/ });
      const more = page.getByRole("button", { name: "さらに表示", exact: true });
      await page.getByText("45件 · 合計 45分").waitFor();
      await page.getByText("45件のうち20件を表示中").waitFor();
      assert.equal(await rows.count(), 20);
      await more.press("Enter");
      await page.getByText("45件のうち40件を表示中").waitFor();
      assert.ok(await rows.nth(20).evaluate(el => el === document.activeElement));
      await more.press("Enter");
      await more.waitFor({ state: "detached" });
      assert.equal(await rows.count(), 45);
      assert.ok(await rows.nth(40).evaluate(el => el === document.activeElement));
      await page.getByText("45件 · 合計 45分").waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

      const pending = name => page.getByRole("listitem").filter({ hasText: "保留・再送停止" }).getByText(name);
      for (const path of ["/", "/?view=candidates"]) {
        await page.goto(origin + path);
        await pending("A社 · Example project A").waitFor();
      }
      // Without the directory the warning stays and shows what is known.
      for (const answer of [route => route.fulfill({ status: 500 }), route => route.abort("failed")]) {
        await page.route("**/v1/projects", answer);
        for (const path of ["/", "/?view=candidates"]) {
          await page.goto(origin + path);
          await pending(`${clientId} · ${projectId}`).waitFor();
        }
        await page.unroute("**/v1/projects", answer);
      }
    });
  }
});
