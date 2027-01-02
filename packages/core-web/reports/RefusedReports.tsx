import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import CopyToClipboard from "@cloudscape-design/components/copy-to-clipboard";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import SpaceBetween from "@cloudscape-design/components/space-between";
import Textarea from "@cloudscape-design/components/textarea";
import { useId } from "react";
import { bodyOf, isWhole, readable } from "./parts";
import { ReportText } from "./ReportText";
import type { RefusedReport, ReportEdits } from "./useReportEdits";

function Refused({ report, forget }: { report: RefusedReport; forget(): void }) {
  const id = useId();
  const label = `${report.client}　${report.period}　原本 ${report.originalVersion}`;
  return <SpaceBetween size="s">
    {isWhole(report.parts) ? <FormField label={label} controlId={id}>
      <Textarea controlId={id} value={bodyOf(report.parts)} rows={7} readOnly />
    </FormField> : <><h3>{label}</h3><ReportText parts={report.parts} label={label} /></>}
    <SpaceBetween direction="horizontal" size="xs">
      <CopyToClipboard variant="button" textToCopy={readable(report.parts)} copyButtonText="文をコピー" copySuccessText="コピーしました" copyErrorText="コピーできません。文を選んでコピーしてください" />
      <Button onClick={forget}>この文を破棄</Button>
    </SpaceBetween>
  </SpaceBetween>;
}

/** Texts that were not accepted. They belong to no draft any more, so they can only be copied. */
export function RefusedReports({ edits }: { edits: ReportEdits }) {
  const reports = edits.refused();
  if (!reports.length) return null;
  return <Container header={<Header variant="h2" description="設定、利用許可、ログイン、本文の版のどれかが変わり、保存できませんでした。必要な文をコピーしてから破棄してください。ページを離れると消えます。">保存できなかった文</Header>}>
    <SpaceBetween size="l">{reports.map(report => <Refused key={report.id} report={report} forget={() => edits.forget(report.id)} />)}</SpaceBetween>
  </Container>;
}
