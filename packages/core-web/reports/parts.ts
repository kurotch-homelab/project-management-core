import type { ReportPart, ReportTextPart, ShownReview } from "@project-management/core-server";

export type ShownRevision = ShownReview["revisions"][number];

/** What the screen shows of a revision. Without parts, or where they cannot be read, it is one field with all that is saved. */
export const partsOf = ({ division, body }: ShownRevision): readonly ReportPart[] => division.kind === "parts" ? division.parts : [{ kind: "text", text: body, label: "" }];
export const isUnreadable = ({ division }: ShownRevision) => division.kind === "unreadable";
export const isWhole = (parts: readonly ReportPart[]) => parts.length === 1 && parts[0].kind === "text" && parts[0].label === "";

export const textsOf = (parts: readonly ReportPart[]) => parts.filter(part => part.kind === "text").map(part => part.text);

/** Whether both say the same. What the program saves for a text is left to it. */
export const sameTexts = (a: readonly ReportPart[], b: readonly ReportPart[]) => JSON.stringify(textsOf(a)) === JSON.stringify(textsOf(b));

/** Whether texts written for the one belong to the same places of the other. */
export const sameFrame = (a: readonly ReportPart[], b: readonly ReportPart[]) => a.length === b.length &&
  a.every(({ kind, text }, index) => kind === b[index].kind && (kind === "text" || text === b[index].text));

/** An option by what it is called, and everything else as it is. */
export function shownText({ text, input }: ReportTextPart) {
  const option = input?.type === "choice" ? input.options.find(option => option.value === text) : undefined;
  return option === undefined ? text : option.label;
}

/** For the clipboard: the headings as they are shown, and nothing of what the program hides in the text. */
export const readable = (parts: readonly ReportPart[]) => isWhole(parts) ? parts[0].text
  : parts.map((part, index) => {
    if (part.kind === "fixed") return part.label;
    const text = shownText(part).replace(/^\n+|\n+$/g, ""), before = parts[index - 1];
    return text && part.input && !(before?.kind === "fixed" && !before.section && before.label) ? `${part.label}：${text}` : text;
  }).filter(Boolean).join("\n");
