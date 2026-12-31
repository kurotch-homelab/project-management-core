import assert from "node:assert/strict";
import test from "node:test";
import { confirmAll, type Outcome } from "../projects/confirmAll.ts";
import { clientName, joined, labels, unconfirmed } from "../projects/names.ts";

const scope = { connectionId: "c", organizationId: "o", memberId: "m", userId: "u" };
const changes = ["p1", "p2", "p3"].map(projectId => ({ scope, projectId, from: "2025-12-01", clientId: "a", version: 0 }));

async function run(answers: (number | Error)[], sameView: () => Promise<boolean> = async () => true, limit = Infinity) {
  const sent: string[] = [];
  const results = await confirmAll(changes, {
    async send(change) {
      const answer = answers[sent.push(change.projectId) - 1];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    sameView, proceed: () => sent.length < limit,
  });
  return { sent, results: [...results.values()] };
}

test("bulk confirmation reports each project and stops when it cannot know the state", async () => {
  const cases: [Parameters<typeof run>, Outcome[], number][] = [
    [[[204, 204, 204]], ["saved", "saved", "saved"], 3],
    [[[204, 409, 204]], ["saved", "conflict", "saved"], 3],
    [[[204, 400, 204]], ["saved", "refused", "saved"], 3],
    [[[204, 409], async () => false], ["saved", "conflict", "notSent"], 2],
    [[[204, 409], async () => { throw new Error(); }], ["saved", "conflict", "notSent"], 2],
    [[[204, new Error()]], ["saved", "unknown", "notSent"], 2],
    [[[503]], ["unknown", "notSent", "notSent"], 1],
    [[[204, 401]], ["saved", "refused", "notSent"], 2],
    [[[204, 204, 204], undefined, 1], ["saved", "notSent", "notSent"], 1],
  ];
  for (const [input, results, sent] of cases) {
    const actual = await run(...input);
    assert.deepEqual(actual.results, results);
    assert.equal(actual.sent.length, sent);
  }
});

test("names carry an ID only when they are ambiguous", () => {
  assert.deepEqual([...labels([{ id: "1", name: "開発" }, { id: "2", name: "保守" }, { id: "3", name: "開発" }]).values()], ["開発（1）", "保守", "開発（3）"]);
  const directory = { clients: [{ id: "a", name: "A社", archived: false }] };
  assert.deepEqual([clientName(directory, "a"), clientName(directory, null), clientName(directory, "z")], ["A社", "所属履歴不明", "z"]);
  assert.deepEqual(unconfirmed({ projects: [{ id: 1, periods: [] }, { id: 2, periods: [{}] }] }).map(p => p.id), [1]);
});

test("periods that follow each other with the same client read as one", () => {
  const period = (from: string, untilExclusive: string | null, clientId: string | null) => ({ from, untilExclusive, clientId });
  assert.deepEqual(joined([period("2025-10-01", "2025-11-01", "a"), period("2025-11-01", "2025-12-01", "a"), period("2025-12-01", "2026-01-01", null),
    period("2026-01-01", "2026-02-01", "a"), period("2026-02-01", null, "b")]),
  [period("2025-10-01", "2025-12-01", "a"), period("2025-12-01", "2026-01-01", null), period("2026-01-01", "2026-02-01", "a"), period("2026-02-01", null, "b")]);
  // A gap keeps them apart.
  assert.equal(joined([period("2025-10-01", "2025-11-01", "a"), period("2025-11-02", null, "a")]).length, 2);
  assert.deepEqual(joined([]), []);
});
