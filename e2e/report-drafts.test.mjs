import assert from "node:assert/strict";
import test from "node:test";
import { projectFixture } from "../tests/owner-project-fixture.mjs";
import { clientId, organization } from "../packages/core-server/test/owner-fixture.ts";
import { day, reportFixture } from "../packages/core-server/test/report-fixture.mjs";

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
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const generate = reports.generate;
  reports.generate = async input => {
    entered.resolve();
    await release.promise;
    return generate(input);
  };
  const receipt = page.waitForResponse(r => r.url().includes("/v1/reports/") && r.request().method() === "POST");
  let id;
  try {
    await page.getByRole("button", { name: "下書きを作成", exact: true, disabled: false }).press("Enter");
    const accepted = await receipt;
    assert.equal(accepted.status(), 202);
    id = (await accepted.json()).id;
    await entered.promise;
    await owner.context.close();
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM report_originals")).rows[0].n, 0);
  } finally { release.resolve(); }
  // Verify the committed job and original before opening another browser or polling any product API.
  // The generator was reached with this row locked. Wait for its transaction to finish,
  // then take a fresh snapshot for the original so a slow commit cannot hide it.
  const { rows: [job] } = await pool.query(`SELECT state,client_id,period FROM report_jobs WHERE id=$1 FOR UPDATE`, [id]);
  assert.deepEqual(job, { state: "completed", client_id: clientId, period: day });
  const { rows: [row] } = await pool.query(
    "SELECT version,body,included,excluded FROM report_originals WHERE job_id=$1 AND client_id=$2 AND period=$3",
    [id, clientId, day]);
  assert.deepEqual(row, { version: 1, body: "日報の作業", included: 1, excluded: 16 });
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
