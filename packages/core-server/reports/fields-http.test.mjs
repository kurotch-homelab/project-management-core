import assert from "node:assert/strict";
import test from "node:test";
import { clientA, day, generationFixture, material, projectA, report } from "../test/generation-fixture.mjs";
import { finish, split, write } from "../test/fields-fixture.mjs";

test("a text with an error stops its own change and the approval", { timeout: 60_000 }, async t => {
  const f = await generationFixture(t, { reports: { finish, split } });
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await pc.materials(material("r1", "一覧を直す"));
  const id = await f.draft(clientA, day);
  assert.equal(await pc.result(await pc.claim(), { text: report("概要の文\n\n[[P1]]\n一覧を直した") }), 204);
  await f.settled(clientA, day, id);
  const read = async () => (await (await f.act(clientA, day, id, "")).json()).revisions;
  const post = async change => { const response = await f.act(clientA, day, id, "", change); return [response.status, response.status === 422 ? await response.json() : null]; };
  const save = (texts, revision) => post({ action: "saveTexts", revision, approved: false, texts });
  const [{ body, parts }] = await read();
  const own = parts.filter(part => part.kind === "text");
  assert.deepEqual(own.map(({ text, input, rule, collapsed, error }) => [text, input?.type, !!rule, collapsed, error]), [["概要の文", undefined, true, undefined, undefined],
    ["remote", "choice", false, undefined, undefined], ["", "date", true, undefined, undefined], ["一覧を直した", undefined, true, undefined, undefined], ["", undefined, false, true, undefined]]);
  assert.deepEqual(parts.filter(part => part.section).map(part => part.label), ["Example project A"]);
  const texts = own.map(part => part.text), place = "場所を選んでください。";
  assert.deepEqual(await save(texts.with(1, "自宅"), 1), [422, { code: "invalidText", text: 1, error: place }]);
  assert.deepEqual(await save(texts.with(2, day), 1), [422, { code: "invalidText", text: 2, error: "作業日より後の日付を選んでください。" }]);
  assert.equal((await read()).length, 1);

  // A program saved it as a whole. The rest can be edited, but the report is not approved.
  assert.deepEqual(await post({ action: "save", revision: 1, approved: false, body: body.replace("\nremote\n", "\n自宅\n") }), [204, null]);
  assert.equal((await read())[1].parts.find(part => part.error).error, place);
  assert.deepEqual(await post({ action: "approve", revision: 2 }), [422, { code: "invalidText", text: 1, error: place }]);
  assert.deepEqual(await post({ action: "approve", revision: 1 }), [409, null]);
  assert.deepEqual(await save(texts.with(1, "自宅").with(0, "直した概要"), 2), [204, null]);
  assert.deepEqual(await post({ action: "approve", revision: 3 }), [422, { code: "invalidText", text: 1, error: place }]);
  assert.deepEqual(await save(texts.with(1, "office").with(0, "直した概要"), 3), [204, null]);
  assert.deepEqual(await post({ action: "approve", revision: 4 }), [204, null]);
  assert.ok((await read())[3].approvedAt);

  // With a way to write them, no words of the owner are refused, and none of its signs leave the server with the report.
  const mark = body.match(/<!-- work .* -->/)[0], words = `# 見出し\n### 場所\n${mark}\n\n   \n## Example project A`;
  const current = texts.with(1, "office").with(0, "直した概要"), change = { action: "saveTexts", revision: 4, approved: true, texts: current.with(3, words) };
  assert.equal((await post(change))[0], 422);
  f.offered.write = write;
  assert.deepEqual(await post(change), [204, null]);
  const last = (await read())[4], done = last.parts.filter(part => part.kind === "text")[3];
  assert.equal(done.text, words);
  assert.ok(done.saved.includes("<!-- line -->") && last.body.includes(done.saved));
  assert.equal(last.parts.map(part => part.saved ?? part.text).join(""), last.body);
  assert.deepEqual(last.parts.filter(part => part.kind === "fixed"), parts.filter(part => part.kind === "fixed"));
  assert.deepEqual(await post({ action: "approve", revision: 5 }), [204, null]);
  const file = await (await f.act(clientA, day, id, "/5/markdown")).text();
  assert.ok(file.includes(words) && file.includes(mark) && !file.includes("<!-- line -->"));

  // What a program broke is one text, and the owner can mend it.
  assert.deepEqual(await post({ action: "save", revision: 5, approved: true, body: last.body.replaceAll("<!-- work", "<!- work") }), [204, null]);
  assert.equal((await read())[5].parts.length, 1);
  assert.deepEqual(await save([last.body], 6), [204, null]);
  assert.deepEqual((await read())[6].parts, last.parts);
});
