import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const directory = new URL("../reports/", import.meta.url);
const sources = async (end: string) => Promise.all((await readdir(directory)).filter(name => name.endsWith(end)).map(async name => ({ name, text: await readFile(new URL(name, directory), "utf8") })));

test("only the queue writes jobs, and each of its changes asks for the ticket", async () => {
  const files = await sources(".ts");
  assert.ok(files.length > 15);
  const writes = /(?:INSERT INTO|UPDATE|DELETE FROM|TRUNCATE)\s+(?:ONLY\s+)?public\.(?:report_jobs|report_outages)\b/;
  for (const { name, text } of files) if (name !== "queue.ts") assert.ok(!writes.test(text), `${name} changes jobs through queue.ts`);
  const { text } = files.find(file => file.name === "queue.ts")!;
  const updates = text.split(/(?=UPDATE public\.report_jobs)/).slice(1).map(part => part.slice(0, part.indexOf("`")));
  assert.equal(updates.length, 6);
  for (const update of updates) assert.match(update, /\$\{held\}|samePlace\("j", "(?:turn|chosen)"\)|j\.worker=(?:r\.id|\$1)\b/, update);
});

test("reports ask one clock", async () => {
  for (const { name, text } of [...await sources(".ts"), ...(await sources(".sql")).filter(({ name }) => /^00[34]/.test(name))]) {
    const rest = text.replace("LANGUAGE sql VOLATILE AS 'SELECT clock_timestamp()'", "");
    assert.ok(!/\b(?:clock_timestamp|statement_timestamp|transaction_timestamp|now)\(\)|\bcurrent_(?:timestamp|date|time)\b|\bnew Date\(\)|\bDate\.now\b|Temporal\.Now\b/i.test(rest.replaceAll("performance.now()", "")), `${name} uses report_clock`);
  }
});
