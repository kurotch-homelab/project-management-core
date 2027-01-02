import assert from "node:assert/strict";
import test from "node:test";
import { hang } from "../test/databases.mjs";
import { at, clientA, day, generationFixture, material, month, projectA, report } from "../test/generation-fixture.mjs";
import { finish, split } from "../test/parts-fixture.mjs";

test("the owner's texts are put into the saved revision and its marks stay", { timeout: hang }, async t => {
  const f = await generationFixture(t, { reports: { finish, split } });
  f.upstream.entries = [{ id: "00000000-0000-4000-8000-000000000901", project_id: projectA, type: "work", billable: true, start: at(day, "10:00"), end: at(day, "11:30"), description: "架空の作業" }];
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await pc.materials(material("r1", "一覧を直す"));
  for (const period of [day, month]) await t.test(period, async () => {
    const id = await f.draft(clientA, period);
    assert.equal(await pc.result(await pc.claim(), { text: report("概要の文\n\n[[P1]]\n一覧を直した") }), 204);
    await f.settled(clientA, period, id);
    const read = async () => (await (await f.act(clientA, period, id, "")).json()).revisions.map(({ division, ...row }) => ({ ...row, kind: division.kind, parts: division.parts }));
    const save = (texts, revision = 1, approved = false) => f.act(clientA, period, id, "", { action: "saveTexts", revision, approved, texts });
    const [{ body, parts }] = await read();
    const mark = `<!-- work ${projectA} ${day} 5400 -->`;
    assert.ok(body.includes(mark));
    assert.equal(parts.map(part => part.text).join(""), body);
    assert.deepEqual(parts.filter(part => part.kind === "text").map(part => [part.label, part.text]), [["概要", "概要の文"],
      ["Example project A の DONE", "一覧を直した"], ["Example project A の NEXT", ""]]);

    for (const texts of [[], ["a", "b"], ["a", "b", "c", "d"]]) assert.equal((await save(texts)).status, 409);
    assert.equal((await save(["a", "b", "c"], 2)).status, 409);
    assert.equal((await save(["a", "b", "c"], 1, true)).status, 409);
    assert.equal((await save(["a", "b", 1])).status, 400);
    const forged = await save(["a", "b", "次の作業\n" + mark]);
    assert.deepEqual([forged.status, await forged.json()], [422, { code: "looksFixed", text: 2 }]);
    assert.equal((await read()).length, 1);

    const texts = ["直した概要\n", "", "<!-- 自分のメモ -->\n次の作業"];
    assert.deepEqual((await Promise.all([save(texts), save(texts)])).map(r => r.status).sort(), [204, 409]);
    const [, second] = await read();
    assert.deepEqual(second.parts.filter(part => part.kind === "text").map(part => part.text), texts);
    assert.deepEqual(second.parts.filter(part => part.kind === "fixed"), parts.filter(part => part.kind === "fixed"));
    // The same texts are no new revision.
    assert.equal((await save(texts, 2)).status, 204);
    assert.equal((await read()).length, 2);

    // An adapter on the server may still replace the whole text, for example with the time of now.
    const whole = second.body.replace(mark, mark.replace("5400", "7200"));
    assert.equal((await f.act(clientA, period, id, "", { action: "save", revision: 2, approved: false, body: whole })).status, 204);
    assert.ok((await read())[2].parts.some(part => part.label === "Example project A　2時間0分"));
    assert.equal((await save(texts, 2)).status, 409);

    // An extension that fails closes the text for changes, but not for reading.
    f.offered.split = () => { throw new Error("架空の障害"); };
    assert.deepEqual((await read()).map(row => row.kind), ["unreadable", "unreadable", "unreadable"]);
    assert.equal((await save(texts, 3)).status, 409);
    delete f.offered.split;
    assert.ok((await read()).every(row => row.kind === "whole"));
    assert.equal((await save([" "], 3)).status, 400);
    assert.equal((await save(["全体を書き換えた文"], 3)).status, 204);
    assert.equal((await read())[3].body, "全体を書き換えた文");
    f.offered.split = split;
  });
});
