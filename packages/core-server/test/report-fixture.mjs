import { readFile } from "node:fs/promises";
import { clientId, projectId, organization } from "./owner-fixture.ts";
import { exampleExtensions, month, secondClient } from "./extension-fixture.mjs";
import { extensionDatabase } from "./extension-database.mjs";

export const day = month + "-15";
export const extensionId = "report-example";
export const target = "/v1/reports/" + clientId + "/" + extensionId;
export const other = "/v1/reports/" + secondClient + "/" + extensionId;

export async function withDeadline(promise, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), 10_000);
    })]);
  } finally { clearTimeout(timer); }
}

export async function reportFixture(t, { migrateReview = true } = {}) {
  const { pool, url } = await extensionDatabase(t);
  for (const migration of ["projects/001_project_history.sql", "reports/001_report_drafts.sql"]) {
    await pool.query(await readFile(new URL("../" + migration, import.meta.url), "utf8"));
  }
  const upgrade = async () => pool.query(await readFile(new URL("../reports/002_report_revisions.sql", import.meta.url), "utf8"));
  if (migrateReview) await upgrade();
  const { config } = exampleExtensions();
  const inputs = [];
  const reports = {
    months: (scope, client) => scope.organizationId === organization && [clientId, secondClient].includes(client) ? [month] : [],
    async read(scope) {
      const sample = (text, start, end, extra = {}) => ({ ...scope, projectId, text, start, end, ...extra });
      const within = (text, extra) => sample(text, "2025-12-14T15:00:00Z", "2025-12-15T15:00:00Z", extra);
      return [
        within("日報の作業", { privateNote: "投影しない項目" }),
        sample("月初の作業", "2025-11-30T15:00:00Z", "2025-11-30T15:00:01Z"),
        sample("月末の作業", "2025-12-31T14:59:59Z", "2025-12-31T15:00:00Z"),
        sample("移管後の作業", "2025-12-15T15:00:00Z", "2025-12-16T00:00:00Z"),
        sample("移管をまたぐ本文", "2025-12-15T14:59:59Z", "2025-12-15T15:00:01Z"),
        sample("月外の本文", "2025-12-31T15:00:00Z", "2025-12-31T15:00:01Z"),
        sample("月境界をまたぐ本文", "2025-11-30T14:59:59Z", "2025-11-30T15:00:01Z"),
        within("所属未確定", { projectId: projectId + "0", clientId, clientName: "同名の取引先" }),
        within("矛盾した所属", { clientId: secondClient }),
        within("別の接続", { connectionId: "secondary" }), within("別の組織", { organizationId: "secondary" }),
        within("別の本人", { userId: "secondary" }), within("別のメンバー", { memberId: "secondary" }),
        within("別のログイン", { subject: "secondary" }), within("別の発行元", { issuer: "secondary" }),
        within("終了未確定", { end: null }), within("日付不明", { start: "2025-02-31T01:00:00Z" }),
      ];
    },
    generate(input) {
      inputs.push(structuredClone(input));
      return input.materials.map(row => row.text).join("\n");
    },
  };
  config.installed.find(item => item.extension.id === extensionId).reports = reports;
  function clients(upstream) {
    upstream.clients[0].name = "同名の取引先";
    upstream.clients.push({ ...upstream.clients[0], id: secondClient });
  }
  async function history(scope) {
    await pool.query(`INSERT INTO project_history
      (connection_id,organization_id,member_id,user_id,project_id,version,changes) VALUES ($1,$2,$3,$4,$5,1,$6)`,
    [scope.connectionId, scope.organizationId, scope.memberId, scope.userId, projectId,
      JSON.stringify({ "2025-12-01": clientId, "2025-12-16": secondClient, "2025-12-31": clientId })]);
  }
  return { upgrade, pool, url, config, inputs, reports, clients, history };
}
