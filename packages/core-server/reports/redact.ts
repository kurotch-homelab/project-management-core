// Work on source characters, regardless of how a reader treats code or tables.
function safeMarkdown(source: string) {
  const parts: string[] = [];
  const section = /[ \t#*-]*\[\[[ \t]*P[1-9][0-9]*[ \t]*\]\]:[ \t]*$/imy;
  const scheme = /(?:https?:\/\/|mailto:)/iy;
  let copy = 0, sectionColon = -1;
  function replace(from: number, end: number, text: string) {
    parts.push(source.slice(copy,from),text);
    copy = end;
  }
  for (let i=0; i<source.length; i++) {
    const c = source[i], next = source[i+1];
    if (i===0 || source[i-1]==="\n") {
      section.lastIndex=i;
      const marker=section.exec(source);
      sectionColon=marker ? i+marker[0].indexOf(":") : -1;
    }
    if (c === "<" && next && /[a-z/!?]/i.test(next)) replace(i,i+1,"＜");
    if (c === "!") {
      let end=i+1;
      while (source[end] === "!") end++;
      if (source[end] === "[") replace(i,end,"");
      i=end-1;
    }
    if (c !== "]" || (next !== "(" && next !== ":")) continue;
    if (i+1===sectionColon) continue;
    let target=i+2;
    while (target<source.length && /[ \t\n]/.test(source[target])) target++;
    // A '<' before a scheme becomes fullwidth, so that spelling can no longer
    // be a destination with an allowed scheme.
    scheme.lastIndex=target;
    if (!scheme.test(source)) replace(i,i+1,"］");
  }
  return parts.join("")+source.slice(copy);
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
