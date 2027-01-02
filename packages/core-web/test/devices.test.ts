import assert from "node:assert/strict";
import test from "node:test";
import { ago, arrange, deviceStates, remaining, type Device, type Workspace } from "../settings/devices.ts";

const now = Date.UTC(2026, 1, 2);
const minute = 60_000, day = 1440 * minute;
const at = (offset: number) => new Date(now + offset).toISOString().replace(".000Z", "Z");
const device = (lastSeen: number | null, expires: number | null): Device => ({ deviceId: "demo-device", number: 1, name: null, platform: null,
  registeredAt: null, revokedAt: null, latestCapture: null, appVersion: null, pending: null,
  lastSeenAt: lastSeen === null ? null : at(lastSeen), expiresAt: expires === null ? null : at(expires) });
const states = (lastSeen: number | null, expires: number | null) => deviceStates(device(lastSeen, expires), now).map(state => state.text);

test("a device names what needs the owner before its ordinary state", () => {
  assert.deepEqual(states(null, null), []);
  assert.deepEqual(states(-15 * minute, 31 * day), ["通信中"]);
  assert.deepEqual(states(-15 * minute - 1000, 31 * day), ["いまは通信していません"]);
  assert.deepEqual(states(-minute, 30 * day), ["期限まであと30日"]);
  assert.deepEqual(states(-3 * day, 1000), ["期限まであと1日", "3日間通信がありません"]);
  assert.deepEqual(states(-minute, 0), ["期限切れ。再接続が必要です"]);
});

test("times are short words and the remaining time never goes below zero", () => {
  assert.deepEqual([-1, 59, 60, 3599, 3600, 48 * 3600 - 1, 48 * 3600].map(seconds => ago(at(-seconds * 1000), now)),
    ["たった今", "たった今", "1分前", "59分前", "1時間前", "47時間前", "2日前"]);
  assert.deepEqual([600_000, 61_001, 500, 0, -5].map(remaining), ["10分00秒", "1分02秒", "0分01秒", "0分00秒", "0分00秒"]);
});

test("workspaces without a decision come first, and rows on the screen keep their place", () => {
  const row = (workspace: string, latestCapture: string | null, changed = {}): Workspace =>
    ({ workspace, firstCapture: null, latestCapture, projectId: null, excluded: false, version: 0, ...changed });
  const rows = [row("decided", at(0), { projectId: "p" }), row("old", at(-day)), row("new", at(-minute)), row("excluded", null, { excluded: true })];
  const names = (list: Workspace[]) => list.map(item => item.workspace);
  const first = names(arrange(rows, []));
  assert.deepEqual(first, ["new", "old", "decided", "excluded"]);
  const later = [...rows.map(item => item.workspace === "new" ? { ...item, projectId: "p" } : item), row("added", at(0))];
  assert.deepEqual(names(arrange(later, first)), ["added", ...first]);
});
