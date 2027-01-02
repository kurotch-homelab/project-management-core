import { parse, postprocess, preprocess } from "micromark";
import { decodeString } from "micromark-util-decode-string";

/** CommonMark resolves escapes and character references in destinations during parsing. */
function destination(raw: string): string | null {
  const url = raw.replace(/[\s\p{Cc}]/gu, "");
  if (!/^(?:https?:\/\/|mailto:)/i.test(url)) return null;
  try { new URL(url); return url; } catch { return null; }
}

// Keep the source spelling, including Markdown extensions that CommonMark treats as text.
function markdownEdits(source: string) {
  const edits = new Uint8Array(source.length);
  // An unclosed inline comment is literal CommonMark text. Avoid making the parser
  // search to the end for each opener. Block comments may continue to EOF.
  const lastClose = source.lastIndexOf("-->");
  const parser = parse({extensions:[{text:{60:{
    tokenize(effects, ok, nok) {
      const offset = this.now().offset;
      return code => {
        if (offset <= lastClose || !source.startsWith("<!--", offset) ||
            source.startsWith(">", offset+4) || source.startsWith("->", offset+4)) return nok(code);
        effects.enter("data");
        effects.consume(code);
        effects.exit("data");
        return ok;
      };
    }
  }}}]});
  const events = postprocess(parser.document().write(preprocess()(source, undefined, true)));
  let changed = false, start = 0, allowed = false;
  for (const [phase, token] of events) {
    const {type} = token, begin = token.start.offset, end = token.end.offset;
    if (phase === "exit") {
      if (type === "resource" && !allowed) { edits.fill(1, begin, end); changed = true; }
      continue;
    }
    if (type === "htmlText" || type === "htmlFlow") {
      for (let i = begin; i < end; i++) if (source[i] === "<") edits[i] = 2;
    } else if (type === "labelImageMarker") edits[begin] = 1;
    else if (type === "autolinkProtocol" && !destination(source.slice(begin, end))) edits[begin-1] = 2;
    else if (type === "definitionMarker") { start = begin; continue; }
    else if (type === "definitionDestination") {
      const raw = source.slice(begin, end);
      if (destination(decodeString(raw.startsWith("<") ? raw.slice(1,-1) : raw))) continue;
      edits[start] = 1;
      edits.fill(1, begin, end);
    } else if (type === "resource") { allowed = false; continue; }
    else if (type === "resourceDestinationString") {
      allowed = !!destination(decodeString(source.slice(begin, end))); continue;
    } else continue;
    changed = true;
  }
  return changed ? edits : null;
}

function safeMarkdown(source: string) {
  const edits = markdownEdits(source);
  if (!edits) return source;
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < edits.length; i++) {
    if (!edits[i]) continue;
    parts.push(source.slice(start, i));
    if (edits[i] === 2) parts.push("&lt;");
    start = i + 1;
  }
  parts.push(source.slice(start));
  const result = parts.join("");
  if (!markdownEdits(result)) return result;
  return result.replace(/<|!\[|\]\(|\]:/g, token =>
    ({"<":"&lt;", "![":"!&#91;", "](":"&#93;(", "]:":"&#93;:"})[token]!);
}

export function plain(text: string) {
  return text.replace(/\r\n?/g, "\n").replace(/[\p{Cs}\ufeff\u202a-\u202e\u2066-\u2069]|(?![\n\t])\p{Cc}/gu, "");
}

/** At most `maximum` code points. */
export function clip(text: string, maximum: number) {
  if (text.length <= maximum) return text;
  const points = [...text];
  return points.length <= maximum ? text : points.slice(0, maximum).join("");
}

/**
 * The report inside what a CLI printed, or null. The text can repeat anything found in the materials, so it loses
 * the markup that would load or run something when the saved Markdown is opened elsewhere.
 */
export function extractReport(output: string, maximum: number) {
  const text = plain(output);
  const close = text.lastIndexOf("</REPORT>");
  const open = close < 0 ? -1 : text.lastIndexOf("<REPORT>", close);
  if (open < 0) return null;
  const body = text.slice(open + "<REPORT>".length, close);
  const markdown = safeMarkdown(body.startsWith("\n") && body.endsWith("\n") ? body.slice(1,-1) : body);
  return markdown.trim().length > 0 && markdown.length <= maximum ? markdown : null;
}
