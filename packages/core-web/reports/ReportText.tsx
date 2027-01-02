import { useId, type ReactNode } from "react";
import FormField from "@cloudscape-design/components/form-field";
import Textarea from "@cloudscape-design/components/textarea";
import type { ReportPart } from "@project-management/core-server";
import { isWhole } from "./parts";

interface Props {
  parts: readonly ReportPart[];
  /** Called with the number of a part and its new text. Without it the text is only shown. */
  edit?(index: number, text: string): void;
  busy?: boolean;
  /** Why the text of one part was not accepted. */
  problem?: { index: number; text: string } | null;
  /** What a text in one piece is called. */
  label: string;
}

/** What the program put into a report is a heading. What the owner writes is a field below it, or plain text. */
export function ReportText({ parts, edit, busy = false, problem, label }: Props) {
  const id = useId();
  const field = (part: ReportPart, index: number, visible?: ReactNode) =>
    <FormField label={visible} controlId={id + index} stretch={!isWhole(parts)} errorText={problem?.index === index && problem.text}>
      <Textarea controlId={id + index} ariaLabel={visible ? undefined : part.label || label} value={part.text} readOnly={busy}
      rows={isWhole(parts) ? 7 : Math.min(10, Math.max(2, part.text.split("\n").length))} onChange={({ detail }) => edit!(index, detail.value)} />
    </FormField>;
  const shown = (text: string) => <p className="report-text">{text}</p>;
  if (isWhole(parts)) return edit ? field(parts[0], 0, label) : shown(parts[0].text);
  return <div role="group" aria-label={label} className="report-parts">{parts.map((part, index) => {
    if (part.kind === "fixed") return part.label && <h4 key={index}>{part.label}</h4>;
    const headed = parts[index - 1]?.kind === "fixed" && !!parts[index - 1].label;
    return <div key={index} data-part={index}>
      {edit ? field(part, index, headed ? undefined : part.label || label)
        : <>{!headed && part.text.trim() && <strong>{part.label}</strong>}{part.text.trim() ? shown(part.text) : <p className="report-nothing">記入なし</p>}</>}
    </div>;
  })}</div>;
}
