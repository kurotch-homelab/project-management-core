import { useEffect, useId, useRef } from "react";
import Button from "@cloudscape-design/components/button";
import ButtonDropdown from "@cloudscape-design/components/button-dropdown";
import DatePicker from "@cloudscape-design/components/date-picker";
import ExpandableSection from "@cloudscape-design/components/expandable-section";
import FormField from "@cloudscape-design/components/form-field";
import Select from "@cloudscape-design/components/select";
import SpaceBetween from "@cloudscape-design/components/space-between";
import Textarea from "@cloudscape-design/components/textarea";
import type { ReportPart, ReportTextPart } from "@project-management/core-server";
import { validDate } from "@project-management/core-server/projects/history";
import { fieldProblem, misfit } from "@project-management/core-server/reports/fields";
import { isWhole, shownText } from "./parts";

export interface PartProblem { index: number; text: string }

interface Editing {
  /** The saved parts. They decide which control a field has, so it stays the same while its text changes. */
  saved: readonly ReportPart[];
  /** Called with the number of a part and its new text. */
  edit(index: number, text: string): void;
  busy: boolean;
  /** Why the text of one part was not accepted. It takes the focus. */
  problem: PartProblem | null;
  /** What the owner has opened and closed, by the number of the part. */
  isOpen(index: number): boolean | undefined;
  setOpen(indexes: readonly number[], open: boolean): void;
}

interface Props {
  parts: readonly ReportPart[];
  /** Without it the text is only shown. */
  editing?: Editing;
  /** What a text in one piece is called. */
  label: string;
}

function Field({ part, saved, index, label, visible, whole, editing: { edit, busy, problem } }: {
  part: ReportTextPart; saved: ReportTextPart; index: number; label: string; visible: boolean; whole: boolean; editing: Editing;
}) {
  const id = useId();
  const { text, input, rule } = part;
  const own = problem?.index === index ? problem : null;
  // A saved text that does not suit the control stays as it is, in a field that can hold it.
  const unsuited = misfit(saved) !== null;
  const change = ({ detail }: { detail: { value: string } }) => edit(index, detail.value);
  const common = { controlId: id, ariaLabel: visible ? undefined : label, readOnly: busy };
  const control = input?.type === "date" && (saved.text === "" || validDate(saved.text))
    ? <DatePicker {...common} value={text} format="iso" inputFormat="iso" placeholder="YYYY-MM-DD" onChange={change}
        isDateEnabled={date => misfit({ input, text: [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, "0")).join("-") }) === null} />
    : input?.type === "choice" && !unsuited
      ? <Select {...common} options={input.options.map(({ value, label }) => ({ value, label }))} placeholder="選んでください"
          selectedOption={input.options.find(option => option.value === text) ?? null}
          onChange={({ detail }) => edit(index, detail.selectedOption.value!)} />
      : <Textarea {...common} value={text} rows={whole ? 7 : Math.min(10, Math.max(2, text.split("\n").length))} onChange={change} />;
  return <FormField label={visible && label} controlId={id} stretch={!whole && !input}
    errorText={own?.text ?? (text === saved.text && fieldProblem(saved))} constraintText={rule}>{control}</FormField>;
}

/** What the program put into a report is a heading. What the owner writes is a field below it, or plain text. */
export function ReportText({ parts, editing, label }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const problem = editing?.problem;
  useEffect(() => {
    if (problem) root.current?.querySelector<HTMLElement>(`[data-part="${problem.index}"] :is(textarea, input, [role="combobox"], button)`)?.focus();
  }, [problem]);
  if (isWhole(parts)) {
    const part = parts[0] as ReportTextPart;
    return editing ? <div ref={root} data-part={0}><Field part={part} saved={editing.saved[0] as ReportTextPart} index={0} label={label} visible whole editing={editing} /></div>
      : <p className="report-text">{part.text}</p>;
  }

  const starts = parts.flatMap((part, index) => part.kind === "fixed" && part.section ? [index] : []);
  /** A heading right above a field says what it is for, unless it stands for everything that follows. */
  const headingOf = (index: number) => {
    const before = parts[index - 1];
    return before?.kind === "fixed" && !before.section && before.label || null;
  };
  const folded = (index: number) => {
    const part = editing?.saved[index];
    return part?.kind === "text" && part.collapsed === true && fieldProblem(part) === null && part.text.trim() === "";
  };

  function piece(part: ReportPart, index: number, Heading: "h4" | "h5") {
    if (part.kind === "fixed") {
      // A folded field shows this heading itself.
      if (!part.label || (parts[index + 1]?.kind === "text" && folded(index + 1))) return null;
      return <Heading key={index}>{part.label}</Heading>;
    }
    const heading = headingOf(index), name = part.label || label;
    if (!editing) {
      const text = shownText(part);
      return <div key={index} data-part={index}>
        {!heading && (part.input || text.trim()) && <strong>{part.label}</strong>}
        {text.trim() ? <p className="report-text">{text}</p> : <p className="report-nothing">記入なし</p>}
      </div>;
    }
    const fold = folded(index);
    const field = <Field part={part} saved={editing.saved[index] as ReportTextPart} index={index} label={name} visible={!heading && !fold} whole={false} editing={editing} />;
    return <div key={index} data-part={index}>{fold
      ? <ExpandableSection variant="inline" headerText={heading ?? name} headingTagOverride={Heading} expanded={editing.isOpen(index) ?? false}
          onChange={({ detail }) => editing.setOpen([index], detail.expanded)}>{field}</ExpandableSection>
      : field}</div>;
  }
  const range = (from: number, to: number, Heading: "h4" | "h5") => parts.slice(from, to).map((part, offset) => piece(part, from + offset, Heading));
  const open = (start: number) => editing?.isOpen(start) ?? true;
  const someOpen = starts.some(open);

  return <div role="group" aria-label={label} className="report-parts" ref={root}>
    {editing && starts.length > 1 && <SpaceBetween direction="horizontal" size="xs">
      <ButtonDropdown items={starts.map(start => ({ id: String(start), text: parts[start].label }))} onItemClick={({ detail }) => {
        const start = Number(detail.id);
        editing.setOpen([start], true);
        // The whole section takes the focus. Its heading acts when a key is let go, so the key that chose it here would fold it.
        const section = root.current?.querySelector<HTMLElement>(`[data-section="${start}"]`);
        section?.focus({ preventScroll: true });
        section?.scrollIntoView({ block: "start" });
      }}>見出しへ移動</ButtonDropdown>
      <Button onClick={() => editing.setOpen(starts, !someOpen)}>{someOpen ? "すべて畳む" : "すべて開く"}</Button>
    </SpaceBetween>}
    {range(0, starts[0] ?? parts.length, "h4")}
    {starts.map((start, at) => {
      const inside = <div className="report-parts">{range(start + 1, starts[at + 1] ?? parts.length, "h5")}</div>;
      return <div key={start} data-section={start} className="report-section" role="group" aria-label={parts[start].label} tabIndex={editing && -1}>{editing
        ? <ExpandableSection headerText={parts[start].label} headingTagOverride="h4" expanded={open(start)}
            onChange={({ detail }) => editing.setOpen([start], detail.expanded)}>{inside}</ExpandableSection>
        : <><h4>{parts[start].label}</h4>{inside}</>}</div>;
    })}
  </div>;
}
