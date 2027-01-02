import type { Device, Workspace } from "@project-management/core-server";

export type { Device, Workspace } from "@project-management/core-server";

const minute = 60_000;
const day = 24 * 60 * minute;

/** A device reports every five minutes while it runs. */
const talking = 15 * minute;
const quiet = 3 * day;
const expiring = 30 * day;

export function ago(instant: string, now: number) {
  const minutes = Math.floor(Math.max(0, now - Date.parse(instant)) / minute);
  if (minutes < 1) return "たった今";
  if (minutes < 60) return `${minutes}分前`;
  return minutes < 48 * 60 ? `${Math.floor(minutes / 60)}時間前` : `${Math.floor(minutes / 60 / 24)}日前`;
}

export type DeviceState = { type: "success" | "stopped" | "warning" | "error"; text: string; reconnect?: true };

/** What the owner should know first. Problems that need an action come before the ordinary state. */
export function deviceStates({ expiresAt, lastSeenAt }: Device, now: number): DeviceState[] {
  const states: DeviceState[] = [];
  const left = expiresAt === null ? Infinity : Date.parse(expiresAt) - now;
  if (left <= 0) return [{ type: "error", text: "期限切れ。再接続が必要です", reconnect: true }];
  if (left <= expiring) states.push({ type: "warning", text: `期限まであと${Math.max(1, Math.ceil(left / day))}日`, reconnect: true });
  if (lastSeenAt !== null) {
    const silence = now - Date.parse(lastSeenAt);
    if (silence >= quiet) states.push({ type: "warning", text: `${Math.floor(silence / day)}日間通信がありません` });
    else if (!states.length) states.push(silence <= talking ? { type: "success", text: "通信中" } : { type: "stopped", text: "いまは通信していません" });
  }
  return states;
}

export const undecided = ({ projectId, excluded }: Workspace) => projectId === null && !excluded;

/** Rows keep their place while the page is open. New ones and, at first, undecided ones come first. */
export function arrange(workspaces: readonly Workspace[], shown: readonly string[]) {
  const place = new Map(shown.map((name, index) => [name, index]));
  const latest = (row: Workspace) => row.latestCapture ?? "";
  return workspaces.toSorted((a, b) => (place.get(a.workspace) ?? -1) - (place.get(b.workspace) ?? -1) ||
    Number(undecided(b)) - Number(undecided(a)) || (latest(a) < latest(b) ? 1 : latest(a) > latest(b) ? -1 : 0));
}

/**
 * Everything that decides how much room the page needs: which rows there are, their names, and which of them have materials. The rest of an answer
 * fits into the lines it already has.
 */
export function rows(devices: readonly Device[], workspaces: readonly Workspace[]) {
  return JSON.stringify([devices.map(({ deviceId, name, revokedAt }) => [deviceId, name, revokedAt !== null]),
    workspaces.map(row => [row.workspace, row.materials !== null]).toSorted(), workspaces.some(undecided)]);
}

export function remaining(milliseconds: number) {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  return `${Math.floor(seconds / 60)}分${String(seconds % 60).padStart(2, "0")}秒`;
}

export async function send(path: string, method: "POST" | "PATCH" | "PUT", body: unknown) {
  return fetch(path, { method, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}
