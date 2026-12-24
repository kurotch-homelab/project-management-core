import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { organization, otherOrganization, projectId } from "../test/owner-fixture.ts";
import { registrationFixture } from "./fixture.mjs";

test("owner confirmation rechecks identity, actual entries and membership before reserving an interval", { timeout: 60_000 }, async t => {
  const f = await registrationFixture(t);
  assert.deepEqual(await f.get(f.root), { enabled: false, pending: [] });
  assert.equal((await f.post({ ...f.target(), confirmation: "a".repeat(64) })).status, 403);
  f.restart(true);
  await f.login();
  const initial = await f.review();
  assert.equal((await f.post(initial, { Cookie: "" })).status, 401);
  assert.equal((await f.post(initial, { Origin: "" })).status, 403);
  assert.equal((await f.post({ ...initial, projectId })).status, 400);
  assert.equal((await f.post({ ...initial, end: f.target(5).end })).status, 409);
  const reads = () => f.upstream.reads.filter(path => path.endsWith("/time-entries")).length;
  for (const [type,billable,project] of [["work",false,projectId],["break",true,projectId],["work",true,randomUUID()]]) {
    const before = reads();
    f.upstream.entries = [{ id: randomUUID(), project_id: project, start: initial.start, end: f.target().end, type, billable }];
    assert.equal((await f.post(initial)).status, 409);
    assert.ok(reads() > before);
  }
  f.upstream.entries = [];
  await f.select(otherOrganization);
  assert.equal((await f.post(initial)).status, 409);
  await f.select(organization);
  assert.equal((await f.post(initial)).status, 409);
  const beforeChange = await f.review();
  const member = f.upstream.member;
  f.upstream.member = randomUUID();
  assert.equal((await f.post(beforeChange)).status, 409);
  f.upstream.member = member;
  await f.assign(f.companyB, 1);
  assert.equal((await f.post(beforeChange)).status, 409);
  const ready = await f.review();
  f.upstream.fail = true;
  assert.equal((await f.post(ready)).status, 503);
  f.upstream.fail = false;
  assert.deepEqual(await f.rows(), []);
  assert.equal(f.calls.length, 0);
  const before = reads();
  const concurrent = await Promise.all([f.post(ready), f.post(ready)]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200,409]);
  assert.ok(reads() >= before + 3);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.rows(), [{ project_id: projectId, client_id: f.companyB, state: "confirmed" }]);
  for (const p of Object.values((await f.summary()).periods)) {
    assert.equal(p.actual.seconds, 2);
    assert.equal(p.candidates.seconds, 6);
  }
  for (const [n,mode] of [[5,"lost"],[9,"lostAfterSave"],[15,"nonbillable"],[20,"break"],[25,"unavailable"]]) {
    f.fixture.mode = mode;
    const input = await f.review(n);
    assert.equal((await f.post(input)).status, 202);
    f.upstream.fail = false;
    assert.equal((await f.post(input)).status, 409);
  }
  f.restart(true);
  await f.login();
  const history = await f.get(f.root);
  assert.equal(history.pending.length, 5);
  const blocked = await f.get(f.root + "/review?" + new URLSearchParams(f.target(5)));
  assert.deepEqual([blocked.state, blocked.options], ["pending",[]]);
  assert.equal((await f.post(ready)).status, 409);
  assert.equal(f.calls.length, 6);
  for (const p of Object.values((await f.summary()).periods)) {
    assert.equal(p.actual.seconds, 4);
    assert.equal(p.candidates.seconds, 2);
  }
  await f.select(otherOrganization);
  assert.equal((await f.get(f.root)).pending.length, 0);
});
