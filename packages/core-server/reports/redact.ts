import { fromMarkdown } from "mdast-util-from-markdown";
import { toMarkdown } from "mdast-util-to-markdown";
import type { Nodes, RootContent, PhrasingContent } from "mdast";

/** CommonMark resolves escapes and character references in destinations during parsing. */
function destination(raw: string): string | null {
  const url = raw.replace(/[\s\p{Cc}]/gu, "");
  if (!/^(?:https?:\/\/|mailto:)/i.test(url)) return null;
  try { new URL(url); return url; } catch { return null; }
}

function serializeMarkdown(source: string) {
  const root = fromMarkdown(source);
  const allowed = new Set(root.children.filter(n => n.type === "definition" && destination(n.url)).map(n => n.type === "definition" && n.identifier));
  function safe(node: Nodes, inline = false): (RootContent | PhrasingContent)[] {
    if (node.type === "root") return node.children.flatMap(child => safe(child));
    if (node.type === "html") {
      if (node.value.startsWith("<!--")) return [];
      const text = {type:"text" as const, value:node.value};
      return inline ? [text] : [{type:"paragraph", position:node.position, children:[text]}];
    }
    if (node.type === "image" || node.type === "imageReference") return [{type:"text", value:node.alt ?? ""}];
    if (node.type === "definition" || node.type === "link") {
      const url = destination(node.url);
      if (!url) return node.type === "definition" ? [] : node.children.flatMap(child => safe(child, true));
      node.url = url;
    }
    if (node.type === "linkReference" && !allowed.has(node.identifier)) return node.children.flatMap(child => safe(child, true));
    if ("children" in node) {
      const phrasing = node.type !== "blockquote" && node.type !== "list" && node.type !== "listItem";
      for (const [index, child] of node.children.entries()) {
        if (child.type !== "html" || !child.value.startsWith("<!--")) continue;
        const before = node.children[index-1], after = node.children[index+1];
        if (before?.type === "text" && (!after || (after.type === "text" && after.value.startsWith("\n")))) {
          before.value = before.value.trimEnd();
        }
      }
      node.children = node.children.flatMap(child => safe(child, phrasing)) as typeof node.children;
    }
    return [node];
  }
  root.children = root.children.flatMap(child => safe(child));
  return toMarkdown(root, {bullet:"-", resourceLink:true, emphasis:"*", join:[(left,right) => left.position && right.position && right.position.start.line === left.position.end.line+1 ? 0 : undefined], handlers:{
    text(node, parent, state, info) {
      return state.safe(node.value, info).replace(/\\?</g, "&lt;");
    }
  }}).replaceAll("<", "&lt;").replace(/^([ \t]*(?:#{1,6}\s+)?)[\\]*\[[\\]*\[(P[0-9]+)[\\]*\][\\]*\]([：:]?[ \t]*)$/gm,"$1[[$2]]$3").trim();
}

function safeMarkdown(source: string) {
  function permitted(node: Nodes): boolean {
    if (node.type === "html" || node.type === "image" || node.type === "imageReference") return false;
    if ((node.type === "link" || node.type === "definition") && !destination(node.url)) return false;
    return !("children" in node) || node.children.every(permitted);
  }
  let text = serializeMarkdown(source);
  while (!permitted(fromMarkdown(text))) {
    const next = serializeMarkdown(text);
    if (next === text) return "";
    text = next;
  }
  return text;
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
  const markdown = safeMarkdown(text.slice(open + "<REPORT>".length, close));
  return markdown && markdown.length <= maximum ? markdown : null;
}
