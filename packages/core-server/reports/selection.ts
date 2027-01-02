import { limits } from "./prompts.ts";
import type { RoutedMaterial } from "./routing.ts";

export interface Piece {
  text: string;
  /** The material the piece shows. */
  id?: string;
  /** Requests, commits, descriptions and the last reply of a session matter more than the replies in between. */
  essential: boolean;
}

const kinds = { request: "依頼", reply: "報告", commit: "コミット" } as const;

/** One piece per material, grouped by project and session in the order the sessions began. */
export function materialPieces(rows: readonly (RoutedMaterial & { text: string })[], descriptions: readonly { projectId: string; text: string }[],
  projectName: (id: string) => string, timeZone: string): Piece[] {
  const sorted = [...rows].sort((a, b) => a.at.getTime() - b.at.getTime() || (a.id < b.id ? -1 : 1));
  const groups = new Map<string, typeof sorted>();
  const lastReply = new Map<string, string>();
  for (const row of sorted) {
    const key = JSON.stringify([row.projectId, row.kind === "commit" ? null : row.session, row.workspace]);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
    if (row.kind === "reply") lastReply.set(key, row.id);
  }
  const clock = new Intl.DateTimeFormat("ja-JP", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const label = (text: string) => text.replace(/\s+/g, " ").trim();
  const pieces: Piece[] = [];
  let session = 0;
  for (const [key, group] of groups) {
    const [first] = group;
    const source = first.kind === "commit" ? "コミット" : `会話${++session}`;
    for (const row of group) {
      pieces.push({
        id: row.id,
        text: `【${label(projectName(row.projectId))}／${label(row.workspace)}／${source}】${clock.format(row.at)} ${kinds[row.kind]}\n${row.text}`,
        essential: row.kind !== "reply" || lastReply.get(key) === row.id,
      });
    }
  }
  for (const row of descriptions) pieces.push({ text: `【${label(projectName(row.projectId))}／時間記録の説明】\n${row.text}`, essential: true });
  return pieces;
}

const join = (pieces: readonly { text: string }[]) => pieces.map(piece => piece.text).join("\n\n");

/** Splits texts into chunks within the budget. A text that is longer than a whole chunk is cut. */
export function chunks(texts: readonly string[], budget: number) {
  const result: string[] = [];
  let current = "";
  for (const text of texts) {
    for (let at = 0; at < text.length; at += budget) {
      const part = text.slice(at, at + budget).replace(/\p{Cs}/gu, "");
      if (current && current.length + 2 + part.length > budget) {
        result.push(current);
        current = "";
      }
      current += (current ? "\n\n" : "") + part;
    }
  }
  if (current) result.push(current);
  return result;
}

/** Everything if it fits, else the essential pieces with the latest others, else the essential pieces in parts. */
export function fit(pieces: readonly Piece[], budget = limits.materials, maximumParts = limits.parts): { parts: string[]; omitted: number; kept: readonly number[] } {
  const size = (piece: Piece) => piece.text.length + 2;
  const all = pieces.map((_, index) => index);
  let total = pieces.reduce((sum, piece) => sum + size(piece), 0);
  if (total <= budget) return { parts: pieces.length ? [join(pieces)] : [], omitted: 0, kept: all };
  const keep = new Set(all.filter(index => pieces[index].essential));
  total = [...keep].reduce((sum, index) => sum + size(pieces[index]), 0);
  if (total <= budget) {
    for (const index of all.toReversed()) {
      if (keep.has(index) || total + size(pieces[index]) > budget) continue;
      keep.add(index);
      total += size(pieces[index]);
    }
    const kept = all.filter(index => keep.has(index));
    return { parts: [join(kept.map(index => pieces[index]))], omitted: pieces.length - kept.length, kept };
  }
  // Beyond the last part the sessions that began first go first: the later ones say what was finished.
  let kept = all.filter(index => keep.has(index));
  let parts = chunks(kept.map(index => pieces[index].text), budget);
  while (parts.length > maximumParts) {
    kept = kept.slice(Math.ceil(kept.length * (parts.length - maximumParts) / parts.length));
    parts = chunks(kept.map(index => pieces[index].text), budget);
  }
  return { parts, omitted: pieces.length - kept.length, kept };
}
