import type { ReportPromptContext } from "./prompts.ts";
import { extractReport, plain } from "./redact.ts";

export interface ReportSection { projectId: string; text: string }

/**
 * Turns the text of a device into the text that is saved. Runs synchronously, without side effects, and can run again.
 * `text` is everything in one piece under the project names, `sections` has one entry per project of the context,
 * empty where nothing was written, and `overview` is what came before the first project.
 */
export type FinishReport = (context: Readonly<ReportPromptContext>, text: string, sections: readonly ReportSection[], overview: string) => string;

/** The one report a device returned, or null if it is unclear where it begins or ends. Nothing may stand around it. */
export function readReport(output: string, maximum: number) {
  const text = plain(output).trim();
  const marks = text.match(/<\s*\/?\s*REPORT\b[^>]*>/gi) ?? [];
  return marks.length === 2 && marks[0] === "<REPORT>" && marks[1] === "</REPORT>" && text.startsWith("<REPORT>") && text.endsWith("</REPORT>")
    ? extractReport(text, maximum) : null;
}

export const finishedMaximum = 100_000;

/** Kept with a run, because the numbers of the projects only mean something for its own prompt. */
export interface FinishContext {
  context: ReportPromptContext;
  /** The project of P1, P2 and so on. */
  order: string[];
  /** In the order of `context.reports`, which is kept without the texts. Versions never change, so they can be read again. */
  versions: ReportVersion[];
}

export interface ReportVersion { date: string; version: number; revision: number }

/**
 * Splits at the lines that name a project. Null if a number is unknown or repeated, if one is hidden inside a line,
 * or if nothing was written for any project: the text could then belong to the wrong one.
 */
export function splitSections(body: string, order: readonly string[]) {
  const texts = new Map<number, string[]>();
  const overview: string[] = [];
  let current = overview;
  for (const line of body.split("\n")) {
    const marker = /^[\s#*-]*\[\[\s*P([0-9]+)\s*\]\][\s*:：]*$/i.exec(line);
    if (!marker) {
      if (/\[\[\s*P\s*[0-9]/i.test(line)) return null;
      current.push(line);
      continue;
    }
    const number = Number(marker[1]);
    if (String(number) !== marker[1] || number < 1 || number > order.length || texts.has(number)) return null;
    texts.set(number, current = []);
  }
  const sections = order.map((projectId, index) => ({ projectId, text: (texts.get(index + 1) ?? []).join("\n").trim() }));
  return sections.some(section => section.text) ? { overview: overview.join("\n").trim(), sections } : null;
}

function frozen<T>(value: T): T {
  if (value && typeof value === "object") { Object.values(value).forEach(frozen); Object.freeze(value); }
  return value;
}

/** The finished text, or null when the extension failed or broke the limits. */
export function finishReport(finish: FinishReport, { context }: FinishContext, parts: NonNullable<ReturnType<typeof splitSections>>) {
  const names = new Map(context.projects.map(project => [project.id, project.name.replace(/\s+/g, " ").trim()]));
  const text = [parts.overview, ...parts.sections.filter(section => section.text).map(section => `## ${names.get(section.projectId)}\n${section.text}`)]
    .filter(Boolean).join("\n\n");
  try {
    const result: unknown = finish(frozen(structuredClone(context)), text, frozen(structuredClone(parts.sections)), parts.overview);
    // A promise is refused, and its rejection must not stop the server.
    if (result instanceof Promise) result.catch(() => {});
    return typeof result === "string" && result.trim() && result.length <= finishedMaximum && !/[\0\p{Cs}]/u.test(result) ? result : null;
  } catch { return null; }
}
