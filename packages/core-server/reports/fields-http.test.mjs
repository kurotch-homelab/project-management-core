import assert from "node:assert/strict";
import test from "node:test";
import { hang } from "../test/databases.mjs";
import { at, clientA, day, generationFixture, material, month, projectA, report } from "../test/generation-fixture.mjs";
import { finish, split, write } from "../test/fields-fixture.mjs";

const shown = ({ division, ...row }) => ({ ...row, kind: division.kind, parts: division.parts });
const listed = value => `「${value}」は選べる値ではありません。次のどれかに書き換えてください：remote（リモート）、office（出社）`;

test("a text with an error stops its own change and the approval", { timeout: hang }, async t => {
  const f = await generationFixture(t, { reports: { finish, split } });
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await pc.materials(material("r1", "一覧を直す"));
  const id = await f.draft(clientA, day);
  assert.equal(await pc.result(await pc.claim(), { text: report("概要の文\n\n[[P1]]\n一覧を直した") }), 204);
  await f.settled(clientA, day, id);
  const read = async () => (await (await f.act(clientA, day, id, "")).json()).revisions.map(shown);
  const post = async change => { const response = await f.act(clientA, day, id, "", change); return [response.status, response.status === 422 ? await response.json() : null]; };
  const save = (texts, revision) => post({ action: "saveTexts", revision, approved: false, texts });
  const [{ body, parts }] = await read();
  const own = parts.filter(part => part.kind === "text");
  assert.deepEqual(own.map(({ text, input, rule, collapsed, error }) => [text, input?.type, !!rule, collapsed, error]), [["概要の文", undefined, true, undefined, undefined],
    ["remote", "choice", false, undefined, undefined], ["", "date", true, undefined, undefined], ["一覧を直した", undefined, true, undefined, undefined], ["", undefined, false, true, undefined]]);
  assert.deepEqual(parts.filter(part => part.section).map(part => part.label), ["Example project A"]);
  const texts = own.map(part => part.text), place = "場所を選んでください。", home = `${place} ${listed("自宅")}`;
  assert.deepEqual(await save(texts.with(1, "自宅"), 1), [422, { code: "invalidText", text: 1, error: home }]);
  assert.deepEqual(await save(texts.with(2, day), 1), [422, { code: "invalidText", text: 2, error: "作業日より後の日付を選んでください。" }]);
  assert.equal((await read()).length, 1);

  // A program saved it as a whole. The rest can be edited, but the report is not approved.
  assert.deepEqual(await post({ action: "save", revision: 1, approved: false, body: body.replace("\nremote\n", "\n自宅\n") }), [204, null]);
  assert.equal((await read())[1].parts.find(part => part.error).error, place);
  assert.deepEqual(await post({ action: "approve", revision: 2 }), [422, { code: "invalidText", text: 1, error: home }]);
  assert.deepEqual(await post({ action: "approve", revision: 1 }), [409, null]);
  assert.deepEqual(await save(texts.with(1, "自宅").with(0, "直した概要"), 2), [204, null]);
  assert.deepEqual(await post({ action: "approve", revision: 3 }), [422, { code: "invalidText", text: 1, error: home }]);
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

test("a month reads the owner's words of its daily reports without the signs they are saved with", { timeout: hang }, async t => {
  const contexts = [], finished = [];
  const f = await generationFixture(t, { reports: { split, write, prompt(context) { contexts.push(context); return context.instructions; },
    finish(context, ...rest) { finished.push(context); return finish(context, ...rest); } } });
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await pc.materials(material("r1", "一覧を直す"), material("r2", "次の日の作業", { at: at(month + "-16", "10:00") }));
  const daily = await f.draft(clientA, day);
  assert.equal(await pc.result(await pc.claim(), { text: report("概要の文\n\n[[P1]]\n一覧を直した") }), 204);
  await f.settled(clientA, day, daily);
  const revisions = async () => (await (await f.act(clientA, day, daily, "")).json()).revisions.map(shown);
  const words = "# 本人の見出し\n### 場所\n普通の行", texts = (await revisions())[0].parts.filter(part => part.kind === "text").map(part => part.text);
  assert.equal((await f.act(clientA, day, daily, "", { action: "saveTexts", revision: 1, approved: false, texts: texts.with(3, words) })).status, 204);
  const saved = (await revisions())[1].body;
  assert.ok(saved.includes("<!-- line --># 本人の見出し"));

  const id = await f.draft(clientA, month);
  assert.equal(await pc.result(await pc.claim(), { text: report("次の日の要約") }), 204);
  const run = await pc.claim();
  for (const text of [run.prompt, contexts.at(-1).reports[0].body]) assert.ok(text.includes(words) && !text.includes("<!-- line -->"), text);
  assert.equal(await pc.result(run, { text: report("月の概要\n\n[[P1]]\n月の作業") }), 204);
  assert.equal((await f.settled(clientA, month, id)).state, "completed");
  assert.deepEqual(finished.at(-1).reports, contexts.at(-1).reports);
  // The daily report itself stays as it was saved.
  assert.equal((await revisions())[1].body, saved);
});

test("the kind of a field holds for what the server is sent, also when the extension says nothing", { timeout: hang }, async t => {
  const quiet = body => ({ parts: split(body).parts.map(({ error: _, ...part }) => part.input?.type === "date" ? { ...part, input: { type: "date", min: "2027-02-01", max: "2027-02-28" } } : part) });
  const f = await generationFixture(t, { reports: { finish, split: quiet, write } });
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await pc.materials(material("r1", "一覧を直す"));
  const id = await f.draft(clientA, day);
  assert.equal(await pc.result(await pc.claim(), { text: report("概要の文\n\n[[P1]]\n一覧を直した") }), 204);
  await f.settled(clientA, day, id);
  const read = async () => (await (await f.act(clientA, day, id, "")).json()).revisions.map(shown);
  const post = async change => { const response = await f.act(clientA, day, id, "", change); return [response.status, response.status === 422 ? await response.json() : null]; };
  const save = (texts, revision) => post({ action: "saveTexts", revision, approved: false, texts });
  const [{ body, parts }] = await read(), texts = parts.filter(part => part.kind === "text").map(part => part.text);
  const range = "2027-02-01 以降、2027-02-28 までの日付にしてください。", form = "日付は 2026-01-31 の形で、実在する日を入力してください。";
  for (const [text, value, error] of [[1, "自宅", listed("自宅")], [2, "2027-02-30", form], [2, "来週", form], [2, "2027-03-01", range]]) {
    assert.deepEqual(await save(texts.with(text, value), 1), [422, { code: "invalidText", text, error }]);
  }
  assert.equal((await read()).length, 1);
  // Wrong from before: it does not stop another change, and it does stop the approval.
  assert.deepEqual(await post({ action: "save", revision: 1, approved: false, body: body.replace("\nremote\n", "\n自宅\n") }), [204, null]);
  assert.deepEqual(await save(texts.with(1, "自宅").with(2, "2027-02-15"), 2), [204, null]);
  assert.deepEqual(await post({ action: "approve", revision: 3 }), [422, { code: "invalidText", text: 1, error: listed("自宅") }]);
  assert.deepEqual(await save(texts.with(1, "office").with(2, "2027-02-15"), 3), [204, null]);
  assert.deepEqual(await post({ action: "approve", revision: 4 }), [204, null]);
});

test("a text that cannot be read is neither approved, handed on nor read by a month, and can be mended", { timeout: hang }, async t => {
  const contexts = [], finished = [];
  const f = await generationFixture(t, { reports: { split, write, prompt(context) { contexts.push(context); return context.instructions; },
    finish(context, ...rest) { finished.push(context); return finish(context, ...rest); } } });
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await pc.materials(material("r1", "一覧を直す"));
  const daily = await f.draft(clientA, day);
  assert.equal(await pc.result(await pc.claim(), { text: report("概要の文\n\n[[P1]]\n一覧を直した") }), 204);
  await f.settled(clientA, day, daily);
  const read = async () => (await (await f.act(clientA, day, daily, "")).json()).revisions.map(shown);
  const post = async change => { const response = await f.act(clientA, day, daily, "", change); return [response.status, response.status === 422 ? await response.json() : null]; };
  const broken = () => { throw new Error("架空の障害"); }, unreadable = [422, { code: "unreadable" }];
  const [{ body, parts }] = await read(), texts = parts.filter(part => part.kind === "text").map(part => part.text);
  assert.equal((await post({ action: "saveTexts", revision: 1, approved: false, texts: texts.with(0, "# 本人の概要") }))[0], 204);

  // A wrong text was refused. It is not approved either once nobody can tell what is wrong with it.
  const wrong = (await read())[1].body.replace("\nremote\n", "\n自宅\n");
  assert.equal((await post({ action: "save", revision: 2, approved: false, body: wrong }))[0], 204);
  assert.equal((await post({ action: "approve", revision: 3 }))[1].code, "invalidText");
  f.offered.split = broken;
  assert.deepEqual(await post({ action: "approve", revision: 3 }), unreadable);
  assert.ok((await read()).every(row => row.kind === "unreadable" && row.approvedAt === null));
  // Approved before, it is still not handed on with signs in it.
  f.offered.split = split;
  assert.equal((await post({ action: "saveTexts", revision: 3, approved: false, texts: texts.with(0, "# 本人の概要") }))[0], 204);
  assert.deepEqual(await post({ action: "approve", revision: 4 }), [204, null]);
  f.offered.split = broken;
  const file = await f.act(clientA, day, daily, "/4/markdown");
  assert.deepEqual([file.status, await file.json()], unreadable);
  f.offered.split = split;
  assert.ok((await (await f.act(clientA, day, daily, "/4/markdown")).text()).startsWith("# 本人の概要\n"));

  // A month written from it starts over without it, and reads the materials of that day instead.
  const id = await f.draft(clientA, month), run = await pc.claim();
  assert.ok(run.prompt.includes("# 本人の概要") && contexts.at(-1).reports.length === 1);
  f.offered.split = broken;
  const before = finished.length;
  assert.equal(await pc.result(run, { text: report("月の概要\n\n[[P1]]\n月の作業") }), 204);
  const again = await f.until(() => pc.claim(), Boolean);
  assert.equal(finished.length, before, "not finished from a text nobody could read");
  assert.ok(again.prompt.includes("一覧を直す") && !/本人の概要|<!-- (line|work)/.test(again.prompt), again.prompt);
  assert.equal(await pc.result(again, { text: report("日の要約") }), 204);
  const last = await f.until(() => pc.claim(), Boolean);
  assert.deepEqual(contexts.at(-1).reports, []);
  assert.equal(await pc.result(last, { text: report("月の概要\n\n[[P1]]\n月の作業") }), 204);
  assert.equal((await f.settled(clientA, month, id)).state, "completed");

  // The whole text is one field. Mended, it has its parts again.
  const picky = text => { if (!text.endsWith("直した")) throw new Error("架空の障害"); return { parts: [{ kind: "text", text, label: "欄" }] }; };
  f.offered.split = picky;
  assert.deepEqual(await post({ action: "saveTexts", revision: 4, approved: true, texts: ["途中"] }), [204, null]);
  assert.deepEqual(await post({ action: "saveTexts", revision: 5, approved: false, texts: ["直した"] }), [204, null]);
  assert.deepEqual((await read()).slice(-2).map(row => row.kind), ["unreadable", "parts"]);
  assert.deepEqual(await post({ action: "approve", revision: 6 }), [204, null]);
});

test("an empty text stays empty, whatever is saved in its place", { timeout: hang }, async t => {
  const contexts = [], sign = "<!-- empty -->";
  const f = await generationFixture(t, { reports: { split: body => ({ parts: [{ kind: "text", label: "欄", text: body === sign ? "" : body, saved: body }] }), write: text => text === "" ? sign : text,
    prompt(context) { contexts.push(context); return context.instructions; } } });
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await pc.materials(material("r1", "一覧を直す"));
  const daily = await f.draft(clientA, day);
  assert.equal(await pc.result(await pc.claim(), { text: report("作業") }), 204);
  await f.settled(clientA, day, daily);
  const post = async change => (await f.act(clientA, day, daily, "", change)).status;
  assert.equal(await post({ action: "saveTexts", revision: 1, approved: false, texts: [""] }), 204);
  assert.equal(await post({ action: "approve", revision: 2 }), 204);
  const revision = (await (await f.act(clientA, day, daily, "")).json()).revisions[1];
  assert.deepEqual([revision.body, revision.division.parts[0].text], [sign, ""]);
  const file = await f.act(clientA, day, daily, "/2/markdown");
  assert.deepEqual([file.status, await file.text()], [200, ""]);
  await f.draft(clientA, month);
  const run = await pc.claim();
  assert.deepEqual(contexts.at(-1).reports, [{ date: day, body: "", approved: true }]);
  assert.ok(!run.prompt.includes(sign));
});
