import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const labels: Record<string, string> = JSON.parse(readFileSync(new URL("../../protocol/device-labels.json", import.meta.url), "utf8"));
const screens: Record<string, string[]> = {
  "settings/Workspaces.tsx": ["workspaces", "materials", "time", "off"],
  "settings/Materials.tsx": ["removeMaterials", "time", "off"],
  "settings/DevicePairing.tsx": ["reconnect", "add", "code", "origin"],
  "settings/DevicesPage.tsx": ["pending", "lastContact", "version"],
  "settings/devices.ts": ["expired", "reconnect"],
  "reports/ReportAutomation.tsx": ["preferred", "claude", "codex"],
};

for (const [screen, keys] of Object.entries(screens)) {
  test(screen + " uses the labels shown by the desktop app", () => {
    const source = readFileSync(new URL("../" + screen, import.meta.url), "utf8");
    for (const key of keys) assert.ok(source.includes(labels[key]), screen + " should display " + labels[key]);
  });
}
test("each shared label is checked on a Web screen", () => {
  assert.deepEqual(new Set(Object.values(screens).flat()), new Set(Object.keys(labels)));
});
