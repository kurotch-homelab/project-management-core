import { splitLines } from "../reports/parts.ts";

/** A synthetic report format: an overview, then for each project its name, marks with exact seconds, and two headings. */
const mark = /^<!-- work [\w-]+ \d{4}-\d{2}-\d{2} \d+ -->$/;
const headings = ["### DONE", "### NEXT"];
const hours = seconds => `${Math.floor(seconds / 3600)}時間${Math.round(seconds % 3600 / 60)}分`;

export function finish(context, _text, sections, overview) {
  const written = new Map(sections.map(section => [section.projectId, section.text]));
  return [overview, ...context.projects.flatMap(({ id, name, days }) => [`## ${name}`,
    ...days.map(({ date, seconds }) => `<!-- work ${id} ${date} ${seconds} -->`), "### DONE", written.get(id) ?? "", "### NEXT", ""])].join("\n");
}

export const split = body => {
  let project = "";
  return splitLines((line, index, lines) => {
    if (mark.test(line)) return { label: "" };
    if (line.startsWith("## ") && mark.test(lines[index + 1] ?? "")) {
      let seconds = 0;
      for (let at = index + 1; mark.test(lines[at] ?? ""); at++) seconds += Number(lines[at].split(" ").at(-2));
      project = line.slice(3);
      return { label: `${project}　${hours(seconds)}` };
    }
    return project && headings.includes(line) ? { label: line.slice(4), field: `${project} の ${line.slice(4)}` } : null;
  }, "概要")(body);
};
