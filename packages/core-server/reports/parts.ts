import { validDate } from "../projects/history.ts";
import { fieldProblem, firstProblem } from "./fields.ts";

/** Put there by the program and never changed by the owner. The screen shows the label as a heading, or nothing if it is empty. */
export interface ReportFixedPart { kind: "fixed"; text: string; label: string;
  /** Everything up to the next one of these belongs together, such as all of a project. The owner can fold it. */ section?: boolean }

/** How a text is asked for. The saved text is the date as YYYY-MM-DD, or the value of the chosen option. */
export type ReportInputType = { type: "date"; min?: string; max?: string } | { type: "choice"; options: readonly { value: string; label: string }[] };

/** How the field of a text looks. It changes nothing about what is saved. */
export interface ReportField {
  /** What the field is called, also for a screen reader. */
  label: string;
  /** How to write it. Always shown below the field. */
  rule?: string;
  /** Left out for any text. */
  input?: ReportInputType;
  /** Folded while the saved text is empty. */
  collapsed?: boolean;
}
/** The owner's own. */
export interface ReportTextPart extends ReportField { kind: "text"; /** As the owner wrote it, and reads and edits it. */ text: string;
  /** What the saved text has in this place, if that is something else. See `WriteReportText`. */
  saved?: string;
  /**
   * Why this text is not right, in words for the owner. Follows from the saved text alone. The owner cannot change a
   * text into one with an error, and cannot approve a report that has one. Texts that were left alone do not stop a save.
   */
  error?: string }

/** A piece of a saved text. */
export type ReportPart = ReportFixedPart | ReportTextPart;

/**
 * Tells the parts of a saved text apart. Joined, with `saved` where a part has it, they are the same text to the last
 * character. Runs synchronously and without side effects, on every text of the extension, also on ones that were saved before or made by `generate`.
 */
export type SplitReport = (body: string) => { parts: readonly ReportPart[] };

/**
 * Turns a text of the owner into what is saved for it, so that `split` never takes it for a part of the program and
 * gives back exactly the same `text`. Called only for texts that the owner changed. Without it they are saved as they are.
 */
export type WriteReportText = (text: string, part: Readonly<ReportTextPart>) => string;

/** The owner's texts of one revision, in the order of its `text` parts. Everything else stays as it was saved. */
export interface ReportTextChange { action: "saveTexts"; revision: number; approved: boolean; texts: string[] }

export function validTextChange(value: unknown): value is ReportTextChange {
  return !!value && typeof value === "object" && Object.keys(value).length === 4 && "action" in value && value.action === "saveTexts" &&
    "revision" in value && Number.isInteger(value.revision) && Number(value.revision) >= 1 && Number(value.revision) <= 2147483647 &&
    "approved" in value && typeof value.approved === "boolean" && "texts" in value && Array.isArray(value.texts) &&
    value.texts.every(text => typeof text === "string" && !/[\0\p{Cs}]/u.test(text));
}

const stored = (part: ReportPart) => part.kind === "text" ? part.saved ?? part.text : part.text;
const joined = (parts: readonly ReportPart[]) => parts.map(stored).join("");

const isText = (value: unknown) => typeof value === "string";
const optional = (value: unknown, accept: (value: unknown) => boolean) => value === undefined || accept(value);
const isFlag = (value: unknown) => typeof value === "boolean";

function validInput(value: unknown) {
  if (!value || typeof value !== "object" || !("type" in value)) return false;
  if (value.type === "date") {
    const { min, max } = value as { min?: unknown; max?: unknown };
    const isDate = (day: unknown) => typeof day === "string" && validDate(day);
    return optional(min, isDate) && optional(max, isDate) && !(min && max && min > max);
  }
  if (value.type !== "choice" || !("options" in value) || !Array.isArray(value.options) || !value.options.length) return false;
  return value.options.every(option => isText(option?.value) && isText(option?.label)) && new Set(value.options.map(option => option.value)).size === value.options.length;
}

/** Takes over what belongs to a part, or throws. */
function readPart(part: ReportPart): ReportPart {
  const { kind, text, label } = part;
  if (!isText(text) || !isText(label)) throw new Error("Invalid part");
  if (kind === "fixed" && optional(part.section, isFlag)) return { kind, text, label, ...(part.section && { section: true }) };
  if (kind !== "text" || !optional(part.saved, isText) || !optional(part.rule, isText) || !optional(part.error, isText) || !optional(part.input, validInput) || !optional(part.collapsed, isFlag)) throw new Error("Invalid part");
  const { saved, rule, error, input, collapsed } = part;
  return { kind, text, label, ...(saved !== undefined && saved !== text && { saved }), ...(rule && { rule }), ...(error && { error }), ...(input && { input: input.type === "date" ? { type: input.type, ...(input.min && { min: input.min }), ...(input.max && { max: input.max }) }
    : { type: input.type, options: input.options.map(({ value, label }) => ({ value, label })) } }), ...(collapsed && { collapsed: true }) };
}

/**
 * What is known about a saved text. Each use has to say what it does in all three cases.
 * `whole`: the extension does not tell parts apart, so all of it is the owner's.
 * `parts`: it was divided. Any of the texts, and all of them, may be empty.
 * `unreadable`: the extension failed, broke the form, or lost a character. Nobody knows which words are the owner's.
 */
export type ReportDivision = { kind: "whole" } | { kind: "parts"; parts: ReportPart[] } | { kind: "unreadable" };

export function divide(split: SplitReport | undefined, body: string): ReportDivision {
  if (split === undefined) return { kind: "whole" };
  try {
    const result: unknown = split(body);
    // A promise is refused, and its rejection must not stop the server.
    if (result instanceof Promise) { result.catch(() => {}); return { kind: "unreadable" }; }
    const { parts } = result as { parts?: unknown };
    if (!Array.isArray(parts)) return { kind: "unreadable" };
    const read = parts.map(readPart);
    return joined(read) === body ? { kind: "parts", parts: read } : { kind: "unreadable" };
  } catch { return { kind: "unreadable" }; }
}

/**
 * Every text as the owner wrote it, between the parts of the program. For handing on, where nothing has to be told
 * apart. There is no such thing for an unreadable text: what is saved may hold signs that nobody wrote.
 */
export function plainBody(body: string, division: Exclude<ReportDivision, { kind: "unreadable" }>) {
  return division.kind === "whole" ? body : division.parts.map(part => part.text).join("");
}

const textParts = (parts: readonly ReportPart[]) => parts.filter(part => part.kind === "text");

/** The extension found nothing of its own. The one field holds all of it, so a repair can bring the parts back. */
const undivided = (parts: readonly ReportPart[]) => parts.length === 1 && parts[0].kind === "text" && parts[0].label === "";

type Replaced = { body: string } | { refused: "stale" } | { refused: "mistaken"; text: number | null } | { refused: "wrong"; text: number; error: string };

/**
 * The saved text with the owner's texts in their places. Only what the owner changed is written anew. `stale` if the
 * texts do not belong to it. `mistaken` if the program would not read every part back as it was meant, with the number
 * of the text if it is a single one. `wrong` if the owner changed one into a text that is not right.
 */
export function replaceTexts({ split, write }: { split?: SplitReport; write?: WriteReportText }, body: string, texts: readonly string[]): Replaced {
  const division = divide(split, body);
  // The one field shows what is saved. An unreadable text may take more than one step to mend.
  if (division.kind !== "parts") return texts.length === 1 ? { body: texts[0] } : { refused: "stale" };
  const { parts } = division;
  const before = textParts(parts).map(part => part.text);
  if (before.length !== texts.length) return { refused: "stale" };
  const wrongIn = (parts: readonly ReportPart[], body: string): Replaced => {
    const wrong = firstProblem(parts, (part, index) => texts[index] === before[index] ? null : fieldProblem(part));
    return wrong === null ? { body } : { refused: "wrong", text: wrong.text, error: wrong.reason };
  };
  if (undivided(parts)) {
    const again = divide(split, texts[0]);
    if (again.kind !== "parts") return { refused: "mistaken", text: 0 };
    // The repair brought the parts back. What is wrong with them is told where they can be edited one by one.
    if (!undivided(again.parts)) return { body: texts[0] };
    return again.parts[0].text === texts[0] ? wrongIn(again.parts, texts[0]) : { refused: "mistaken", text: 0 };
  }

  /** The parts as the program reads them with these texts, or null if it does not read exactly these. */
  function placed(texts: readonly string[]) {
    let next = 0;
    const meant: ReportPart[] = [];
    for (const part of parts) {
      if (part.kind === "fixed") { meant.push(part); continue; }
      const text = texts[next++];
      if (text === part.text) { meant.push(part); continue; }
      let saved: unknown = text;
      if (write) try { saved = write(text, structuredClone(part)); } catch { return null; }
      if (saved instanceof Promise) saved.catch(() => {});
      if (typeof saved !== "string" || /[\0\p{Cs}]/u.test(saved)) return null;
      meant.push({ ...part, text, saved });
    }
    const body = joined(meant), again = divide(split, body);
    return again.kind === "parts" && again.parts.length === meant.length && again.parts.every((part, index) => part.kind === meant[index].kind &&
      part.text === meant[index].text && stored(part) === stored(meant[index])) ? { body, parts: again.parts } : null;
  }
  const result = placed(texts);
  if (result !== null) return wrongIn(result.parts, result.body);
  const text = texts.findIndex((value, index) => value !== before[index] && placed(before.with(index, value)) === null);
  return { refused: "mistaken", text: text < 0 ? null : text };
}

/**
 * A `split` for texts whose fixed parts are whole lines. `fixed` gives the label of such a line and null for the
 * owner's. A line with the label "" belongs to the one before it. `field` describes the owner's texts below, or only
 * names them.
 * The line breaks around a fixed line belong to it, so the owner can write or delete anything in between.
 */
export function splitLines(fixed: (line: string, index: number, lines: readonly string[]) => { label: string; section?: boolean; field?: string | ReportField } | null,
  first: string | ReportField = "本文"): SplitReport {
  const described = (field: string | ReportField) => typeof field === "string" ? { label: field } : field;
  return body => {
    const lines = body.split("\n");
    const parts: ReportPart[] = [];
    let field = described(first);
    lines.forEach((line, index) => {
      const mark = fixed(line, index, lines), last = parts.at(-1);
      if (!mark) {
        if (last?.kind === "text") last.text += "\n" + line;
        else parts.push({ ...field, kind: "text", text: line });
        return;
      }
      const text = (last?.kind === "text" ? "\n" : "") + line + (index < lines.length - 1 ? "\n" : "");
      if (mark.label || mark.field) field = described(mark.field ?? mark.label);
      if (last?.kind === "fixed" && !mark.label) last.text += text;
      else parts.push({ kind: "fixed", text, label: mark.label, ...(mark.section && { section: true }) });
    });
    return { parts };
  };
}
