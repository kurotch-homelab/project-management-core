/**
 * A piece of a saved text. `fixed` was put there by the program and is never changed by the owner. `text` is the
 * owner's own. `label` is what the screen shows: the heading of a fixed part, and what the field of a text is called.
 */
export interface ReportPart { kind: "fixed" | "text"; text: string; label: string }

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

/** The parts of a text. Without `split` all of it is the owner's. Null if the extension fails or loses a character. */
export function partsOf(split: SplitReport | undefined, body: string): ReportPart[] | null {
  if (!split) return [{ kind: "text", text: body, label: "" }];
  try {
    const result: unknown = split(body);
    // A promise is refused, and its rejection must not stop the server.
    if (result instanceof Promise) { result.catch(() => {}); return null; }
    const parts = (result as { parts?: unknown } | null)?.parts;
    if (!Array.isArray(parts)) return null;
    const read = parts.map(({ kind, text, label }: ReportPart) => ({ kind, text, label }));
    return read.every(({ kind, text, label }) => (kind === "fixed" || kind === "text") && typeof text === "string" && typeof label === "string") &&
      joined(read) === body ? read : null;
  } catch { return null; }
}

function put(parts: readonly ReportPart[], texts: readonly string[]) {
  let next = 0;
  return parts.map(part => part.kind === "text" ? { ...part, text: texts[next++] } : part);
}

/** Whether the text still consists of exactly these parts. What they are called may depend on the text. */
function keeps(split: SplitReport | undefined, parts: readonly ReportPart[]) {
  const again = partsOf(split, joined(parts));
  return again?.length === parts.length && again.every(({ kind, text }, index) => kind === parts[index].kind && text === parts[index].text);
}

/**
 * The saved text with the owner's texts in their places. `stale` if they do not belong to it. `mistaken` if the
 * program would read one of them as its own part, with the number of that text if it is a single one.
 */
export function replaceTexts(split: SplitReport | undefined, body: string, texts: readonly string[]):
  { body: string } | { refused: "stale" } | { refused: "mistaken"; text: number | null } {
  const parts = partsOf(split, body);
  const saved = parts?.filter(part => part.kind === "text").map(part => part.text);
  if (!parts || saved!.length !== texts.length) return { refused: "stale" };
  const changed = put(parts, texts);
  if (keeps(split, changed)) return { body: joined(changed) };
  const text = texts.findIndex((value, index) => value !== saved![index] && !keeps(split, put(parts, saved!.with(index, value))));
  return { refused: "mistaken", text: text < 0 ? null : text };
}

/**
 * A `split` for texts whose fixed parts are whole lines. `fixed` gives the label of such a line and null for the
 * owner's. A line with the label "" belongs to the one before it. `field` names the owner's texts below.
 * The line breaks around a fixed line belong to it, so the owner can write or delete anything in between.
 */
export function splitLines(fixed: (line: string, index: number, lines: readonly string[]) => { label: string; field?: string } | null, first = "本文"): SplitReport {
  return body => {
    const lines = body.split("\n");
    const parts: ReportPart[] = [];
    let field = first;
    lines.forEach((line, index) => {
      const mark = fixed(line, index, lines), last = parts.at(-1);
      if (!mark) {
        if (last?.kind === "text") last.text += "\n" + line;
        else parts.push({ kind: "text", text: line, label: field });
        return;
      }
      const text = (last?.kind === "text" ? "\n" : "") + line + (index < lines.length - 1 ? "\n" : "");
      if (mark.label || mark.field) field = mark.field ?? mark.label;
      if (last?.kind === "fixed" && !mark.label) last.text += text;
      else parts.push({ kind: "fixed", text, label: mark.label });
    });
    return { parts };
  };
}
