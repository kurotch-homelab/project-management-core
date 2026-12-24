import assert from "node:assert/strict";
import test from "node:test";
import { projectFixture } from "../tests/owner-project-fixture.mjs";
import { clientId, organization } from "../packages/core-server/test/owner-fixture.ts";
import { day, reportFixture, target, withDeadline } from "../packages/core-server/test/report-fixture.mjs";

test("the server saves an original after the requesting browser closes", { timeout: 60_000 }, async t => {
  const { pool, url, config, reports, history, clients, inputs } = await reportFixture(t);
  const fixture = await projectFixture(t, config, url);
  clients(fixture.upstream);
  const owner = await fixture.session(375, "dark");
  await owner.select(organization);
  await history((await (await owner.get("/v1/projects")).json()).scope);
  const page = owner.settings;
  await page.getByRole("link", { name: "クライアント別の拡張機能" }).press("Enter");
  await page.getByLabel("対象クライアント").selectOption(clientId);
  await page.getByRole("switch", { name: "作業報告", exact: true }).press("Space");
  await page.getByLabel("報告の種類").selectOption("day");
  await page.getByLabel("報告の対象日").fill(day);

  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.signal.addEventListener("abort", () => release.resolve(), { once: true });
  const generate = reports.generate;
  reports.generate = async input => {
    entered.resolve();
    await release.promise;
    return generate(input);
  };
  const endpoint = fixture.origin + target + "/" + day;
  let id;
  try {
    const [accepted] = await Promise.all([
      page.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST"),
      page.getByRole("button", { name: "下書きを作成", exact: true, disabled: false }).press("Enter"),
    ]);
    assert.equal(accepted.status(), 202);
    id = accepted.request().postDataJSON().id;
    assert.match(id, /^[a-f0-9-]{36}$/i);
    await withDeadline(entered.promise, "Generator did not receive the accepted request");
    await withDeadline(owner.context.close(), "Requesting browser context did not close");
    const { rows } = await pool.query(`SELECT j.state, count(o.job_id)::int AS originals
      FROM report_jobs j LEFT JOIN report_originals o ON o.job_id=j.id
      WHERE j.id=$1 AND j.client_id=$2 AND j.period=$3 GROUP BY j.state`, [id, clientId, day]);
    assert.deepEqual(rows, [{ state: "pending", originals: 0 }]);
  } finally { release.resolve(); }

  // The generator held the job lock. Wait for its commit before taking a fresh snapshot of the original.
  const db = await pool.connect();
  try {
    await db.query("SET statement_timeout='10s'");
    const { rows: [job] } = await db.query("SELECT state,client_id,period FROM report_jobs WHERE id=$1 FOR UPDATE", [id]);
    assert.deepEqual(job, { state: "completed", client_id: clientId, period: day });
  } finally { db.release(true); }
  const { rows: originals } = await pool.query(
    "SELECT version,body,included,excluded FROM report_originals WHERE job_id=$1 AND client_id=$2 AND period=$3",
    [id, clientId, day]);
  assert.deepEqual(originals, [{ version: 1, body: "日報の作業", included: 1, excluded: 16 }]);
  const [row] = originals;
  assert.equal(inputs.length, 1);
  assert.deepEqual(inputs[0].materials.map(m => m.text), [row.body]);

  const later = await fixture.session(1280, "light");
  t.after(() => later.context.close());
  const again = later.settings;
  await again.getByRole("link", { name: "クライアント別の拡張機能" }).press("Enter");
  await again.getByLabel("対象クライアント").selectOption(clientId);
  await again.getByLabel("報告の種類").selectOption("day");
  await again.getByLabel("報告の対象日").fill(day);
  await again.getByText(row.body, { exact: true }).waitFor();
  await again.getByText(/版 1（採用 1 件、除外 16 件）/).waitFor();
  assert.ok(await again.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});
