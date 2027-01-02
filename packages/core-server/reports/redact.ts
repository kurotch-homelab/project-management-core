import { parse, postprocess, preprocess } from "micromark";
import { labelEnd } from "micromark-core-commonmark";
import { gfm } from "micromark-extension-gfm";
import type { Construct, Extension } from "micromark-util-types";
import { decodeString } from "micromark-util-decode-string";

/** CommonMark resolves escapes and character references in destinations during parsing. */
function destination(raw: string): string | null {
  const url = raw.replace(/[\s\p{Cc}]/gu, "");
  if (!/^(?:https?:\/\/|mailto:)/i.test(url)) return null;
  try { new URL(url); return url; } catch { return null; }
}

// Only inline constructs require a closing delimiter. Flow HTML and code fences
// can run to EOF, so their tokenizer remains unchanged.
function closingDelimiters(source: string): Extension {
  const ends = new Map(["-->", "?>", "]]>", ">", "]", ")", ";"].map(mark => [mark, source.lastIndexOf(mark)]));
  const firstLabel = source.indexOf("[");
  const references = source.includes("]:");
  const backticks = new Map<number,number>();
  for (const run of source.matchAll(/`+/g)) backticks.set(run[0].length,run.index);
  const ahead = (mark: string, offset: number) => ends.get(mark)! > offset;
  const literal: Construct = {tokenize(effects, ok, nok) {
    const offset = this.now().offset;
    return code => {
      let length = 1;
      if (code === 96) {
        while (source.charCodeAt(offset+length) === 96) length++;
        if ((backticks.get(length) ?? -1) > offset) return nok(code);
      } else if (code === 93) {
        if (firstLabel >= 0 && firstLabel < offset && (references || ahead(")",offset))) return nok(code);
      } else if ((code === 33 || code === 91) && !references && !ahead(")",offset)) {
        // Neither an inline resource nor a reference can resolve this label.
        if (code === 91 && source[offset+2] === "]" && /[ xX]/.test(source[offset+1])) return nok(code);
      } else {
        let end = code === 38 ? ";" : code === 60 ? ">" : "]";
        if (code === 60) {
          if (source.startsWith("<!--",offset) && !source.startsWith(">",offset+4) && !source.startsWith("->",offset+4)) end = "-->";
          else if (source.startsWith("<?",offset)) end = "?>";
          else if (source.startsWith("<![CDATA[",offset)) end = "]]>";
        }
        if (ahead(end,offset)) return nok(code);
      }
      effects.enter("data");
      return consume(code);
      function consume(c: typeof code): ReturnType<typeof ok> {
        effects.consume(c);
        if (--length) return consume;
        effects.exit("data");
        return ok;
      }
    };
  }};
  // A shortcut reference may still be valid when its following resource is
  // unfinished. Skip only the attempt to read the parenthesized destination.
  const label: Construct = {...labelEnd,name:"reportLabelEnd",tokenize(effects,ok,nok) {
    const context = this;
    return labelEnd.tokenize.call(this,{...effects,attempt(construct,success,failure) {
      const attempt = effects.attempt(construct,success,failure);
      return code => code === 40 && failure && !ahead(")",context.now().offset) ? failure(code) : attempt(code);
    }},ok,nok);
  }};
  return {disable:{null:["labelEnd"]},text:{33:literal,38:literal,60:literal,91:literal,93:[literal,label],96:literal}};
}

// Collect source ranges from both interpretations before changing any bytes.
function markdownEdits(source: string) {
  const edits = new Uint8Array(source.length);
  const closing = closingDelimiters(source);
  let changed = false;
  for (const dialect of [[],[gfm()]]) {
    const parser = parse({extensions:[...dialect,closing]});
    const events = postprocess(parser.document().write(preprocess()(source, undefined, true)));
    let start = 0, allowed = false;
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
