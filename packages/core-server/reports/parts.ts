import { validDate } from "../projects/history.ts";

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
export interface ReportTextPart extends ReportField { kind: "text"; text: string;
  /**
   * Why this text is not right, in words for the owner. Follows from the saved text alone. The owner cannot change a
   * text into one with an error, and cannot approve a report that has one. Texts that were left alone do not stop a save.
   */
  error?: string }

/** A piece of a saved text. */
export type ReportPart = ReportFixedPart | ReportTextPart;

/**
 * Tells the parts of a saved text apart. Joined, they are the same text to the last character. Runs synchronously and
 * without side effects, on every text of the extension, also on ones that were saved before or made by `generate`.
 */
export type SplitReport = (body: string) => { parts: readonly ReportPart[] };

/** The owner's texts of one revision, in the order of its `text` parts. Everything else stays as it was saved. */
export interface ReportTextChange { action: "saveTexts"; revision: number; approved: boolean; texts: string[] }

export function validTextChange(value: unknown): value is ReportTextChange {
  return !!value && typeof value === "object" && Object.keys(value).length === 4 && "action" in value && value.action === "saveTexts" &&
    "revision" in value && Number.isInteger(value.revision) && Number(value.revision) >= 1 && Number(value.revision) <= 2147483647 &&
    "approved" in value && typeof value.approved === "boolean" && "texts" in value && Array.isArray(value.texts) &&
    value.texts.every(text => typeof text === "string" && !/[\0\p{Cs}]/u.test(text));
}

const joined = (parts: readonly ReportPart[]) => parts.map(part => part.text).join("");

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
  if (kind !== "text" || !optional(part.rule, isText) || !optional(part.error, isText) || !optional(part.input, validInput) || !optional(part.collapsed, isFlag)) throw new Error("Invalid part");
  const { rule, error, input, collapsed } = part;
  return { kind, text, label, ...(rule && { rule }), ...(error && { error }), ...(input && { input: input.type === "date" ? { type: input.type, ...(input.min && { min: input.min }), ...(input.max && { max: input.max }) }
    : { type: input.type, options: input.options.map(({ value, label }) => ({ value, label })) } }), ...(collapsed && { collapsed: true }) };
}

/** The parts of a text. Without `split` all of it is the owner's. Null if the extension fails or loses a character. */
export function partsOf(split: SplitReport | undefined, body: string): ReportPart[] | null {
  if (!split) return [{ kind: "text", text: body, label: "" }];
  try {
    const result: unknown = split(body);
    // A promise is refused, and its rejection must not stop the server.
    if (result instanceof Promise) { result.catch(() => {}); return null; }
    const parts = (result as { parts?: unknown } | null)?.parts;
    if (!Array.isArray(parts)) return null;
    const read = parts.map(readPart);
    return joined(read) === body ? read : null;
  } catch { return null; }
}

function put(parts: readonly ReportPart[], texts: readonly string[]) {
  let next = 0;
  return parts.map(part => part.kind === "text" ? { ...part, text: texts[next++] } : part);
}

/** The parts as the program reads them now, or null if they are not exactly these any more. All but the texts may depend on the text. */
function reread(split: SplitReport | undefined, parts: readonly ReportPart[]) {
  const again = partsOf(split, joined(parts));
  return again?.length === parts.length && again.every(({ kind, text }, index) => kind === parts[index].kind && text === parts[index].text) ? again : null;
}

const textParts = (parts: readonly ReportPart[]) => parts.filter(part => part.kind === "text");

/** The first text that is not right, by its number among the owner's texts. */
export function firstError(parts: readonly ReportPart[] | null, among: (text: number) => boolean = () => true) {
  for (const [text, { error }] of textParts(parts ?? []).entries()) if (error && among(text)) return { text, error };
  return null;
}

/**
 * The saved text with the owner's texts in their places. `stale` if they do not belong to it. `mistaken` if the
 * program would read one of them as its own part, with the number of that text if it is a single one. `wrong` if the
 * owner changed one into a text that is not right.
 */
export function replaceTexts(split: SplitReport | undefined, body: string, texts: readonly string[]):
  { body: string } | { refused: "stale" } | { refused: "mistaken"; text: number | null } | { refused: "wrong"; text: number; error: string } {
  const parts = partsOf(split, body);
  if (!parts) return { refused: "stale" };
  const saved = textParts(parts).map(part => part.text);
  if (saved.length !== texts.length) return { refused: "stale" };
  const changed = put(parts, texts);
  const again = reread(split, changed);
  if (again) {
    const wrong = firstError(again, index => texts[index] !== saved[index]);
    return wrong ? { refused: "wrong", ...wrong } : { body: joined(changed) };
  }
  const text = texts.findIndex((value, index) => value !== saved[index] && !reread(split, put(parts, saved.with(index, value))));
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
