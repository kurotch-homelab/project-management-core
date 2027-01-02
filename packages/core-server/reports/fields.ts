// The rules for what an owner's text may be. The screen and the server both use them, so neither knows others.
import { validDate } from "../projects/history.ts";
import type { ReportPart, ReportTextPart } from "./parts.ts";

/** Why a text does not suit its kind of field, or null. An empty one always does. */
export function misfit({ text, input }: Pick<ReportTextPart, "text" | "input">): string | null {
  if (input === undefined || text === "") return null;
  if (input.type === "choice") return input.options.some(option => option.value === text) ? null
    : `「${text}」は選べる値ではありません。次のどれかに書き換えてください：${input.options.filter(option => option.value !== "").map(({ value, label }) => value === label ? value : `${value}（${label}）`).join("、")}`;
  const { min, max } = input;
  if (!validDate(text)) return "日付は 2026-01-31 の形で、実在する日を入力してください。";
  if ((min === undefined || text >= min) && (max === undefined || text <= max)) return null;
  return [min !== undefined && `${min} 以降`, max !== undefined && `${max} まで`].filter(Boolean).join("、") + "の日付にしてください。";
}

/** Everything that is wrong with a text as the program read it: what the extension says, and what its field does not take. */
export function fieldProblem(part: ReportTextPart): string | null {
  const reasons = [part.error ?? null, misfit(part)].filter(reason => reason !== null);
  return reasons.length ? reasons.join(" ") : null;
}

/** The first of the owner's texts with a problem: its number among the parts, its number among the texts, and the reason. */
export function firstProblem(parts: readonly ReportPart[], look: (part: ReportTextPart, text: number, index: number) => string | null = fieldProblem) {
  let text = 0;
  for (const [index, part] of parts.entries()) {
    if (part.kind !== "text") continue;
    const reason = look(part, text, index);
    if (reason !== null) return { index, text, reason };
    text++;
  }
  return null;
}
