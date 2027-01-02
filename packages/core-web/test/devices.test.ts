import assert from "node:assert/strict";
import test from "node:test";
import { deviceNames } from "../src/deviceNames.ts";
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

test("a device is called by its name, or by its kind and day, and never by its number", () => {
  const row = (number: number, name: string | null, platform: Device["platform"], registeredAt: string | null) => ({ number, name, platform, registeredAt });
  const names = (...rows: ReturnType<typeof row>[]) => [...deviceNames(rows, "Asia/Tokyo").values()];
  assert.deepEqual(names(row(1, "机のPC", "windows", at(0)), row(2, null, "macos", "2026-02-01T15:30:00Z"), row(3, null, null, null)),
    ["机のPC", "macOS（2026/02/02 登録）", "種類不明の端末（登録日不明）"]);
  // Two that would read the same say more, and others stay short.
  assert.deepEqual(names(row(1, "机のPC", "windows", at(0)), row(2, "机のPC", "macos", at(0)), row(3, "居間", "windows", at(0))),
    ["机のPC（Windows、2026/02/02 登録）", "机のPC（macOS、2026/02/02 登録）", "居間"]);
  assert.deepEqual(names(row(1, null, "windows", at(0)), row(2, null, "windows", at(minute))),
    ["Windows（2026/02/02 9:00 登録）", "Windows（2026/02/02 9:01 登録）"]);
});

test("times are short words and the remaining time never goes below zero", () => {
  assert.deepEqual([-1, 59, 60, 3599, 3600, 48 * 3600 - 1, 48 * 3600].map(seconds => ago(at(-seconds * 1000), now)),
    ["たった今", "たった今", "1分前", "59分前", "1時間前", "47時間前", "2日前"]);
  assert.deepEqual([600_000, 61_001, 500, 0, -5].map(remaining), ["10分00秒", "1分02秒", "0分01秒", "0分00秒", "0分00秒"]);
});

test("workspaces without a decision come first, and rows on the screen keep their place", () => {
  const row = (workspace: string, latestCapture: string | null, changed = {}): Workspace =>
    ({ workspace, firstCapture: null, latestCapture, projectId: null, excluded: false, version: 0, materials: null, ...changed });
  const rows = [row("decided", at(0), { projectId: "p" }), row("old", at(-day)), row("new", at(-minute)), row("excluded", null, { excluded: true })];
  const names = (list: Workspace[]) => list.map(item => item.workspace);
  const first = names(arrange(rows, []));
  assert.deepEqual(first, ["new", "old", "decided", "excluded"]);
  const later = [...rows.map(item => item.workspace === "new" ? { ...item, projectId: "p" } : item), row("added", at(0))];
  assert.deepEqual(names(arrange(later, first)), ["added", ...first]);
});
