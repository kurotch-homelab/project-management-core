import { useState } from "react";
import Button from "@cloudscape-design/components/button";
import Header from "@cloudscape-design/components/header";
import { DetailPanel } from "../src/DetailPanel";
import { duration } from "../src/duration";
import { periods, type Period } from "../home/summary";
import type { CandidateInterval, CandidateReport } from "./report";
export type { CandidateReport } from "./report";

function local(instant: string, timeZone: string) {
  return new Intl.DateTimeFormat("ja-JP", { timeZone, dateStyle: "short", timeStyle: "medium", hour12: false }).format(new Date(instant));
}

function identity(row: CandidateInterval) { return row.start + "/" + row.end; }
type OpenCandidate = { period: Period } | { id: string };

export function CandidateRows({ rows, timeZone, onSelect }: {
  rows: CandidateInterval[]; timeZone: string; onSelect: (id: string) => void;
}) {
  const dates = new Intl.DateTimeFormat("ja-JP", { timeZone, dateStyle: "short" });
  const times = new Intl.DateTimeFormat("ja-JP", { timeZone, timeStyle: "medium", hour12: false });
  return <ul className="home-list">{rows.map((row, index) => {
    const start = new Date(row.start);
    const date = dates.format(start);
    const time = times.format(start);
    return <li key={identity(row)}>
      {(index === 0 || date !== dates.format(new Date(rows[index - 1].start))) && <div className="home-date">{date}</div>}
      <button type="button" className="home-row home-candidate" aria-label={`${date} ${time}の候補 ${duration(row.seconds)}`}
        onClick={() => onSelect(identity(row))}>
        <time dateTime={row.start}>{time}</time>
        <strong>{duration(row.seconds)}</strong>
      </button>
    </li>;
  })}</ul>;
}

export function CandidateStatus({ report, retry }: { report: CandidateReport | null; retry: () => void }) {
  if (!report) return <p role="alert">端末の同期状況と候補を取得できません。 <Button onClick={retry}>候補を再取得</Button></p>;
  if (report.status === "unconnected") return <p>端末は未接続です。</p>;
  return <>
    <Header variant="h3">端末別の同期状況</Header>
    <p>基準時 {local(report.context.asOf, report.context.timeZone)}（{report.context.timeZone}）</p>
    <ul className="home-list">{report.devices.map(device => <li key={device.number}>
      端末 {device.number} · {device.latestCapture === null || device.lagSeconds === null ? "連続受領した記録なし" :
        <>最終取得 {local(device.latestCapture, report.context.timeZone)} · 遅延 {duration(device.lagSeconds)}</>}
    </li>)}</ul>
  </>;
}

function CandidateDetail({ row, timeZone, onBack }: { row?: CandidateInterval; timeZone: string; onBack: () => void }) {
  return <DetailPanel title="未登録候補の詳細" onBack={onBack}>
    {row ? <dl className="home-facts">
      <dt>開始</dt><dd>{local(row.start, timeZone)}</dd>
      <dt>終了</dt><dd>{local(row.end, timeZone)}</dd>
      <dt>候補時間</dt><dd>{duration(row.seconds)}</dd>
      <dt>時間帯</dt><dd>{timeZone}</dd>
    </dl> : <p>この候補は更新されました。</p>}
  </DetailPanel>;
}

export function CandidatePanel({ selection, report, retry, onBack }: {
  selection: OpenCandidate; report: CandidateReport | null; retry: () => void; onBack: () => void;
}) {
  const [period, setPeriod] = useState<Period>("period" in selection ? selection.period : "month");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  if ("id" in selection && report) return <CandidateDetail timeZone={report.context.timeZone}
    row={report.periods.month.intervals.find(row => identity(row) === selection.id)} onBack={onBack} />;
  const page = report?.periods[period];
  return <DetailPanel title={periods[period] + "の未登録候補"} onBack={onBack}>
    <label>対象期間 <select value={period} onChange={e => setPeriod(e.target.value as Period)}>
      {Object.entries(periods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select></label>
    {report?.status === "available" && page && <>
      <p>{page.startDate} から · {page.intervals.length}件 · 合計 {duration(page.seconds!)}</p>
      {page.intervals.length === 0 ? <p>この期間の候補はありません。</p> :
        <CandidateRows rows={page.intervals} timeZone={report.context.timeZone} onSelect={setSelectedId} />}
      {selectedId && <CandidateDetail row={page.intervals.find(row => identity(row) === selectedId)}
        timeZone={report.context.timeZone} onBack={() => setSelectedId(null)} />}
    </>}
    <CandidateStatus report={report} retry={retry} />
  </DetailPanel>;
}
