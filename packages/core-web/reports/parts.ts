import type { ReportPart, ReportReview, ReportTextPart } from "@project-management/core-server";

type Revision = ReportReview["revisions"][number];

/** The parts of a revision, in one piece where the extension does not tell them apart or could not. */
export const partsOf = ({ parts, body }: Revision): readonly ReportPart[] => parts ?? [{ kind: "text", text: body, label: "" }];
/** An extension that tells the parts apart could not do so here. The program's parts would be open to changes. */
export const isUnclear = ({ parts }: Revision) => parts === null;
export const isWhole = (parts: readonly ReportPart[]) => parts.length === 1 && parts[0].kind === "text" && !parts[0].label;

export const textsOf = (parts: readonly ReportPart[]) => parts.filter(part => part.kind === "text").map(part => part.text);

/** Whether both say the same. What the program saves for a text is left to it. */
export const sameTexts = (a: readonly ReportPart[], b: readonly ReportPart[]) => JSON.stringify(textsOf(a)) === JSON.stringify(textsOf(b));

/** Whether texts written for the one belong to the same places of the other. */
export const sameFrame = (a: readonly ReportPart[], b: readonly ReportPart[]) => a.length === b.length &&
  a.every(({ kind, text }, index) => kind === b[index].kind && (kind === "text" || text === b[index].text));

export function isoDate(text: string) {
  const date = new Date(text + "T00:00:00Z");
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

/** Why a text does not suit its kind of field, or null. An empty one always does. */
export function misfit({ text, input }: Pick<ReportTextPart, "text" | "input">) {
  if (!input || !text) return null;
  if (input.type === "choice") return input.options.some(option => option.value === text) ? null
    : `「${text}」は選べる値ではありません。次のどれかに書き換えてください：${input.options.filter(option => option.value).map(({ value, label }) => value === label ? value : `${value}（${label}）`).join("、")}`;
  const { min, max } = input;
  if (!isoDate(text)) return "日付は 2026-01-31 の形で入力してください。";
  return (min && text < min) || (max && text > max) ? `${min ? min + " 以降" : ""}${min && max ? "、" : ""}${max ? max + " まで" : ""}の日付にしてください。` : null;
}

/** The first text that the owner has changed into something its field does not take. What was saved before may stay. */
export function firstMisfit(parts: readonly ReportPart[], saved: readonly ReportPart[]) {
  for (const [index, part] of parts.entries()) {
    const text = part.kind === "text" && part.text !== saved[index].text && misfit(part);
    if (text) return { index, text };
  }
  return null;
}

/** The first text that is not right as it was saved. */
export function firstError(parts: readonly ReportPart[]) {
  for (const [index, part] of parts.entries()) if (part.kind === "text" && part.error) return { index, text: part.error };
  return null;
}

/** An option by what it is called, and everything else as it is. */
export const shownText = ({ text, input }: ReportTextPart) => input?.type === "choice" && input.options.find(option => option.value === text)?.label || text;

/** For the clipboard: the headings as they are shown, and nothing of what the program hides in the text. */
export const readable = (parts: readonly ReportPart[]) => isWhole(parts) ? parts[0].text
  : parts.map((part, index) => {
    if (part.kind === "fixed") return part.label;
    const text = shownText(part).replace(/^\n+|\n+$/g, ""), before = parts[index - 1];
    return text && part.input && !(before?.kind === "fixed" && !before.section && before.label) ? `${part.label}：${text}` : text;
  }).filter(Boolean).join("\n");
