import type { ReportPart, ReportReview } from "@project-management/core-server";

type Revision = ReportReview["revisions"][number];

/** The parts of a revision, in one piece where the extension does not tell them apart or could not. */
export const partsOf = ({ parts, body }: Revision): readonly ReportPart[] => parts ?? [{ kind: "text", text: body, label: "" }];
/** An extension that tells the parts apart could not do so here. The program's parts would be open to changes. */
export const isUnclear = ({ parts }: Revision) => parts === null;
export const isWhole = (parts: readonly ReportPart[]) => parts.length === 1 && parts[0].kind === "text" && !parts[0].label;

export const bodyOf = (parts: readonly ReportPart[]) => parts.map(part => part.text).join("");
export const textsOf = (parts: readonly ReportPart[]) => parts.filter(part => part.kind === "text").map(part => part.text);

/** Whether texts written for the one belong to the same places of the other. */
export const sameFrame = (a: readonly ReportPart[], b: readonly ReportPart[]) => a.length === b.length &&
  a.every(({ kind, text }, index) => kind === b[index].kind && (kind === "text" || text === b[index].text));

/** For the clipboard: the headings as they are shown, and nothing of what the program hides in the text. */
export const readable = (parts: readonly ReportPart[]) => isWhole(parts) ? parts[0].text
  : parts.map(({ kind, text, label }) => kind === "fixed" ? label : text.replace(/^\n+|\n+$/g, "")).filter(Boolean).join("\n");
