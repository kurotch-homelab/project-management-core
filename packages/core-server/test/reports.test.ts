import assert from "node:assert/strict";
import test from "node:test";
import { localDraft, selectMaterials } from "../reports/materials.ts";

test("only uninterrupted, confirmed project membership covers a whole source text", () => {
  const scope = { issuer: "issuer", subject: "owner", connectionId: "connection", organizationId: "org", userId: "user", memberId: "member" };
  const row = { ...scope, projectId: "p", text: "確認済み", start: "2025-03-01T00:00:00+09:00", end: "2025-03-04T00:00:00+09:00" };
  const period = { id: "p", clientId: "a", from: "2025-03-01", untilExclusive: null };
  for (const memberships of [
    [],
    [{ ...period, id: "p0" }],
    [period, { ...period, clientId: "a0", from: "2025-03-02", untilExclusive: "2025-03-03" }],
    [{ ...period, untilExclusive: "2025-03-02" }, { ...period, from: "2025-03-03" }],
  ]) {
    const { materials, excluded } = selectMaterials(scope, "a", "2025-03", "Asia/Tokyo", memberships, [row]);
    assert.deepEqual(materials, []);
    assert.equal(excluded, 1);
    assert.equal(localDraft({ period: "2025-03", materials }), "2025-03 月報\n対象の素材はありません。");
  }
  const { materials, excluded } = selectMaterials(scope, "a", "2025-03", "Asia/Tokyo", [period], [row, null, { ...row, end: row.start }]);
  assert.equal(excluded, 2);
  assert.equal(localDraft({ period: "2025-03", materials }), "2025-03 月報\n・確認済み");
});
