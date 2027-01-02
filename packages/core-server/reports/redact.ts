// The desktop embeds the same patterns. Apply secrets first, then local paths.
import rules from "./redaction-rules.json" with { type: "json" };

const expand = (pattern: string) => pattern.replaceAll("{space}", () => rules.space);
const secrets = rules.secrets.map(({ pattern, flags, replacement }) => ({
  pattern: new RegExp(expand(pattern), flags + "g"), replacement,
}));
const localPaths = rules.localPaths.map(pattern => new RegExp(expand(pattern), "gi"));
const candidate = new RegExp(expand(rules.pathCandidate), "g");
const localRoot = new RegExp(rules.localRoot, "i");
const japanese = /[ぁ-ヿ㐀-鿿々]/;

export function redact(text: string, place: string) {
  for (const { pattern, replacement } of secrets) text = text.replace(pattern, replacement);
  for (const pattern of localPaths) text = text.replace(pattern, () => place);
  return text.replace(candidate, (match, method, path: string | undefined, offset: number) => {
    if (!path) return match; // Remote URL.
    const prefix = match.slice(0, match.length - path.length);
    if (localRoot.test(path)) return prefix + place;
    if (method || /^\/(?:api|v\d+)(?:\/|$)/i.test(path) || japanese.test(text[offset - 1] ?? "")) return match;
    return path.split("/").length >= 4 || /\.[a-zA-Z0-9_]{1,12}$/.test(path) ? place : match;
  });
}

/** Keeps line breaks and tabs. Drops other control characters, text direction overrides and broken characters. */
export function plain(text: string) {
  return text.replace(/\r\n?/g, "\n").replace(/[\p{Cs}\u202a-\u202e\u2066-\u2069]|(?![\n\t])\p{Cc}/gu, "");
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
  const body = redact(text.slice(open + "<REPORT>".length, close).trim(), "（パス）")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/!\[([^\]\n]{0,500})\](?:\([^)\n]*\)|\[[^\]\n]*\])?/g, "$1")
    .replace(/<(?=\/?(?:a|audio|base|button|embed|form|frame|iframe|img|input|link|math|meta|object|script|source|style|svg|video)\b)/gi, "&lt;")
    .replace(/(\]\(\s{0,4}<?)(?:javascript|data|vbscript|file):[^)\n]*/gi, "$1#")
    // Removing something can join the pieces of a new comment. Programs put their own marks in comments.
    .replace(/<!--/g, "&lt;!--")
    .trim();
  return body && body.length <= maximum ? body : null;
}
