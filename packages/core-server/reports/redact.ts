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
  const markdown = text.slice(open + "<REPORT>".length, close)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/!\[([^\]\n]{0,500})\](?:\([^)\n]*\)|\[[^\]\n]*\])?/g, "$1")
    .replace(/<(?=\/?(?:a|audio|base|button|embed|form|frame|iframe|img|input|link|math|meta|object|script|source|style|svg|video)\b)/gi, "&lt;")
    .replace(/(\]\(\s{0,4}<?)(?:javascript|data|vbscript|file):[^)\n]*/gi, "$1#")
    // Removing something can join the pieces of a new comment. Programs put their own marks in comments.
    .replace(/<!--/g, "&lt;!--")
    .trim();
  return markdown && markdown.length <= maximum ? markdown : null;
}
