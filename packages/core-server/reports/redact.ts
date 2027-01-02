// Devices hide secrets before sending. The server repeats it before saving, and again on generated text.
// Quantifiers are bounded or cannot overlap, because the text is untrusted.
const mask = "[伏せ字]";

const secrets: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g, mask],
  // The end of a key whose beginning was cut off.
  [/(?:^[A-Za-z0-9+/=]{8,100}\n)*-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/gm, mask],
  [/(:\/\/)[^\s/@]{1,500}@/g, `$1${mask}@`],
  [/\b((?:proxy-)?authorization|(?:set-)?cookie)(["']?\s{0,4}[:=])[^\n]+/gi, `$1$2 ${mask}`],
  [/\b(basic)\s{1,4}(?=[A-Za-z0-9._~+/=-]{20}|[A-Za-z._~+/-]{0,20}[0-9=])[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${mask}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, mask],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[a-z]-[\w-]{10,}|xapp-[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,}|ya29\.[\w-]{20,}|sk-[\w-]{16,}|[srp]k_(?:live|test)_\w{10,}|npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{20,}|pypi-[\w-]{20,}|whsec_[\w+/=]{16,}|SG\.[\w-]{16,}\.[\w-]{16,}|do[opr]_v1_[a-f0-9]{40,})/g, mask],
  [/(hooks\.slack\.com\/(?:services|workflows)\/)[^\s"'<>)]+/gi, `$1${mask}`],
  [/(--[a-z-]{0,30}(?:password|passwd|secret|token|api-?key)[ =])\S+/gi, `$1${mask}`],
  [/(?<![\w.-])(?!(?:max_tokens|tokenCount)\b)([\w.-]{0,60}(?:password|passwd|passphrase|pwd|secret|token|credential|(?:api|access|private|account|signing|encryption)[_-]?key)[\w-]{0,40}["']?[ \t]{0,8}(?:=>|=|:(?=[ \t]{0,8}["']?[!-~]{4}))[ \t]{0,8})(?!\[伏せ字\])(?:"[^"\n]*"|'[^'\n]*'|[^\s,;"'）)]+)/gi, `$1${mask}`],
  [/((?:パスワード|暗証番号|秘密鍵|トークン|シークレット|APIキー)\s{0,4}(?:は|[:：=＝])\s{0,4})[!-~]{4,}/g, `$1${mask}`],
  [/(\b(?:DB_PASS|Ocp-Apim-Subscription-Key)[ \t]*[:=][ \t]*|[?&]sig=)(?!\[伏せ字\])(?:"[^"\n]*"|'[^'\n]*'|[^\s&;,]+)/gi, "$1[伏せ字]"],
  [/(\bcurl[ \t]+-u[ \t]+|\bmysql[ \t]+-p(?=[^\s-]))(?!\[伏せ字\])[^\s;,]+/gi, "$1[伏せ字]"],
  [/(\bpassword[ \t]+is[ \t]+)(?!\[伏せ字\])[!-~]+/gi, "$1[伏せ字]"],
  [/((?:パスワード|暗証番号)「)[^」\n]+/gi, "$1[伏せ字]"],
  [/((?:パスワード|暗証番号)を[ \t]*)[!-~]+(?=[ \t]*に変更)/gi, "$1[伏せ字]"],
  [/\b(bearer)[\s\u3000]{1,4}(?=[A-Za-z]+-[A-Za-z]+|[A-Za-z0-9._~+/=-]{20}|[A-Za-z._~+/-]{0,20}[0-9=])[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [伏せ字]"],
];

const paths: readonly RegExp[] = [
  /\bfile:\/{2,3}[^\s"'<>]+/gi,
  // Folder names may contain spaces. The last name ends at the first one.
  /(?<![A-Za-z0-9])[A-Za-z]:(?:\\{1,2}|\/)(?![\\/])(?:[^\\/\n"'<>|:*?]{1,100}(?:\\{1,2}|\/)){0,40}[^\s\\/"'<>|:*?、。）)\]`]*/g,
  /\\\\[^\s\\"'<>|]{1,100}\\[^\s"'<>|、。）)\]`]+/g,
];

/** `place` stands in for absolute paths, such as the name of the workspace. */
export function redact(text: string, place: string) {
  for (const [pattern, replacement] of secrets) text = text.replace(pattern, replacement);
  for (const pattern of paths) text = text.replace(pattern, () => place);
  return text.replace(/\b(?:https?:\/\/|(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)[ \t]+\/)[^\s\u3000"'<>]*|(?<![A-Za-z0-9_.~\/-])(\/(?!\/)(?:(?:[a-z]\/)?(?:Users|home)\/[^\/\r\n"'<>、。）]{1,100}\/)?[^\s\u3000"'<>|、。）」)\]\x60]*)/gi, (match, path: string | undefined) => {
    if (!path || /^\/(?:api|v\d+)(?:\/|$)/i.test(path)) return match;
    return /^\/(?:[a-z]\/)?(?:Users|home|root|mnt|media|var|tmp|private|Volumes|opt|etc|usr|srv|data|Applications|workspaces?)\//.test(path) || path.split("/").length >= 4 || /\.\w{1,12}$/.test(path) ? place : path;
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
