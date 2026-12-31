import assert from "node:assert/strict";
import test from "node:test";
import { confirmAll, type Outcome } from "../projects/confirmAll.ts";
import { clientName, labels, unconfirmed } from "../projects/names.ts";
import { unconfirmedProjects, unconfirmedRows } from "../work/unconfirmed.ts";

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

test("time outside the client rows is counted by its reason", () => {
  const row = (projectId: string | null, clientId: string | null, seconds: number) => ({ date: "2025-12-01", projectId, clientId, seconds });
  assert.equal(unconfirmedRows([row("p1", "a", 60)]), null);
  assert.deepEqual(unconfirmedRows([row("p1", null, 60), row("p1", null, 30), row("p2", null, 10), row(null, null, 5), row("p3", "a", 1)]),
    { projects: 2, seconds: 100, withoutProjectSeconds: 5 });
});

test("a month is complete only when a client is confirmed on each of its days", () => {
  const period = (from: string, untilExclusive: string | null = null, clientId: string | null = "a") => ({ from, untilExclusive, clientId });
  const projects = [{ periods: [] }, { periods: [period("2025-12-01")] }, { periods: [period("2025-11-15")] }];
  assert.equal(unconfirmedProjects(projects, "2025-12")?.projects, 1);
  assert.equal(unconfirmedProjects(projects, "2025-11")?.projects, 3);
  assert.equal(unconfirmedProjects(projects.slice(1), "2025-12"), null);
  // The membership ended on December 15 and began again in February under another client.
  const ended = [{ periods: [period("2025-10-01", "2025-12-15"), period("2025-12-15", "2026-02-01", null), period("2026-02-01", null, "b")] }];
  assert.deepEqual(["2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02"].map(month => unconfirmedProjects(ended, month)?.projects ?? 0),
    [1, 0, 0, 1, 1, 0]);
  // A change on the first day of a month leaves the month before complete, and so does a direct change of client.
  assert.equal(unconfirmedProjects([{ periods: [period("2025-11-01", "2026-01-01"), period("2026-01-01", null, null)] }], "2025-12"), null);
  assert.equal(unconfirmedProjects([{ periods: [period("2025-11-01", "2025-12-10"), period("2025-12-10", null, "b")] }], "2025-12"), null);
});
