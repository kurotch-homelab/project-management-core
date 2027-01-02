import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
function* sources(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const file = join(folder, entry.name);
    if (entry.isDirectory() && !["tests", "bin", "obj"].includes(entry.name)) yield* sources(file);
    if (entry.isFile() && entry.name.endsWith(".cs")) yield file;
  }
}

test("only the supervised runner starts operating system processes", () => {
  const sites = [];
  for (const file of sources(root)) {
    const source = readFileSync(file, "utf8").replace(/^[ \t]*\/\/.*$/gm, "");
    for (const match of source.matchAll(/\b(?:Process\s*\.\s*Start|new\s+(?:System\.Diagnostics\.)?Process)\s*[(\{]|\b(\w+)\.Start\(\)/g)) {
      if (!["timer", "materialTimer", "generationTimer"].includes(match[1])) sites.push(relative(root, file).replaceAll("\\", "/"));
    }
  }
  assert.deepEqual(sites, ["Sync/OwnedProcess.cs"]);
});
