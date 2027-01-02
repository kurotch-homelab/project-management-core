import { splitLines } from "../reports/parts.ts";

/** A synthetic format whose fields differ: a place to choose, a due date, any text, and a list that is usually empty. */
const mark = /^<!-- work [\w-]+ (\d{4}-\d{2}-\d{2}) (\d+) -->$/;
const places = [{ value: "remote", label: "リモート" }, { value: "office", label: "出社" }];
const names = ["場所", "期日", "DONE", "作業一覧（提出先には送りません）"];

export function finish(context, _text, sections, overview) {
  const written = new Map(sections.map(section => [section.projectId, section.text]));
  return [overview, ...context.projects.flatMap(({ id, name, days }) => [`## ${name}`, ...days.map(({ date, seconds }) => `<!-- work ${id} ${date} ${seconds} -->`),
    "### 場所", "remote", "### 期日", "", "### DONE", written.get(id) ?? "", `### ${names[3]}`, ""])].join("\n");
}

export const split = body => {
  let project = "", last = "";
  const { parts } = splitLines((line, index, lines) => {
    if (mark.test(line)) return { label: "" };
    if (line.startsWith("## ") && mark.test(lines[index + 1] ?? "")) {
      for (let at = index + 1; mark.test(lines[at] ?? ""); at++) last = mark.exec(lines[at])[1];
      project = line.slice(3);
      return { label: project, section: true };
    }
    const name = project && line.startsWith("### ") ? line.slice(4) : "";
    if (!names.includes(name)) return null;
    return { label: name, field: { label: `${project} の ${name}`, ...[{ input: { type: "choice", options: places } },
      { rule: "作業日より後の日付を書きます。", input: { type: "date", min: last } },
      { rule: "終わったことを、1行に1つ書きます。" }, { collapsed: true }][names.indexOf(name)] } };
  }, { label: "概要", rule: "全体を短くまとめます。" })(body);
  return { parts: parts.map(part => {
    if (part.kind === "fixed") return part;
    const error = part.input?.type === "choice" && !places.some(({ value }) => value === part.text) ? "場所を選んでください。"
      : part.input?.type === "date" && part.text && !(part.text > part.input.min) ? "作業日より後の日付を選んでください。" : "";
    return error ? { ...part, error } : part;
  }) };
};
