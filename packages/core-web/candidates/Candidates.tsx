import { useState, type Ref } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Header from "@cloudscape-design/components/header";
import { Registration, type RegistrationStatus } from "./Registration";
import { DetailPanel } from "../src/DetailPanel";
import { duration } from "../src/duration";
import { EmptyState } from "../src/states";
import { useShown } from "../src/useShown";
import { periods, type Period } from "../home/summary";
import type { CandidateInterval, CandidateReport } from "./report";
export type { CandidateReport } from "./report";
export { CandidatesPage } from "./CandidatesPage";

function local(instant: string, timeZone: string) {
  return new Intl.DateTimeFormat("ja-JP", { timeZone, dateStyle: "short", timeStyle: "medium", hour12: false }).format(new Date(instant));
}

function identity(row: CandidateInterval) { return row.start + "/" + row.end; }
type OpenCandidate = { period: Period } | { id: string };

export function CandidateRows({ rows, timeZone, onSelect, listRef }: {
  rows: CandidateInterval[]; timeZone: string; onSelect: (id: string) => void; listRef?: Ref<HTMLUListElement>;
}) {
  const dates = new Intl.DateTimeFormat("ja-JP", { timeZone, dateStyle: "short" });
  const times = new Intl.DateTimeFormat("ja-JP", { timeZone, timeStyle: "medium", hour12: false });
  return <ul className="home-list" ref={listRef}>{rows.map((row, index) => {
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
  if (!report) return <Alert type="error" action={<Button onClick={retry}>候補を再取得</Button>}>端末の同期状況と候補を取得できません。</Alert>;
  if (report.status === "unconnected") return <EmptyState title="端末は未接続です。">
    端末アプリをこのサーバーに登録すると、未登録の時間が候補として並びます。
  </EmptyState>;
  return <>
    <Header variant="h3">端末別の同期状況</Header>
    <p>基準時 {local(report.context.asOf, report.context.timeZone)}（{report.context.timeZone}）</p>
    <ul className="home-list">{report.devices.map(device => <li key={device.number}>
      端末 {device.number} · {device.latestCapture === null || device.lagSeconds === null ? "連続受領した記録なし" :
        <>最終取得 {local(device.latestCapture, report.context.timeZone)} · 遅延 {duration(device.lagSeconds)}</>}
    </li>)}</ul>
  </>;
}

function CandidateDetail({ row, report, period, status, refresh, onBack }: {
  row?: CandidateInterval; report: CandidateReport; period: Period; status?: RegistrationStatus | null; refresh: () => void; onBack: () => void;
}) {
  const timeZone = report.context.timeZone;
  const [outcome, setOutcome] = useState("");
  return <DetailPanel title="未登録候補の詳細" onBack={onBack}>
    {row ? <dl className="home-facts">
      <dt>開始</dt><dd>{local(row.start, timeZone)}</dd>
      <dt>終了</dt><dd>{local(row.end, timeZone)}</dd>
      <dt>候補時間</dt><dd>{duration(row.seconds)}</dd>
      <dt>時間帯</dt><dd>{timeZone}</dd>
    </dl> : <p>この候補は更新されました。</p>}
    {outcome && <p role="status">{outcome}</p>}
    {row && !outcome && (status?.enabled ? <Registration period={period} row={row} report={report} status={status}
      refresh={refresh} settled={message => { setOutcome(message); refresh(); }} />
      : <p>{status === null ? "時間登録の状態を取得できません。" : status ? "時間登録は無効です。" : "登録設定を確認中"}</p>)}
  </DetailPanel>;
}

export function CandidatePanel({ selection, report, status, retry, onBack }: {
  status?: RegistrationStatus | null;
  selection: OpenCandidate; report: CandidateReport | null; retry: () => void; onBack: () => void;
}) {
  const [period, setPeriod] = useState<Period>("period" in selection ? selection.period : "month");
  if ("id" in selection && report) return <CandidateDetail key={selection.id} report={report} status={status} refresh={retry} period="month"
    row={report.periods.month.intervals.find(row => identity(row) === selection.id)} onBack={onBack} />;
  return <DetailPanel title={periods[period] + "の未登録候補"} onBack={onBack}>
    <label className="work-control">対象期間<select value={period} onChange={e => setPeriod(e.target.value as Period)}>
      {Object.entries(periods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select></label>
    <CandidateList key={period} period={period} report={report} status={status} retry={retry} />
    <CandidateStatus report={report} retry={retry} />
  </DetailPanel>;
}

export function CandidateList({ period, report, status, retry }: {
  period: Period; report: CandidateReport | null; status?: RegistrationStatus | null; retry: () => void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const page = report?.periods[period];
  const { shown, list, more } = useShown(page?.intervals.length ?? 0, 20);
  return <>
    {report?.status === "available" && page && <>
      <p>{page.startDate} から · {page.intervals.length}件 · 合計 {duration(page.seconds!)}</p>
      {page.intervals.length === 0 ? <EmptyState title="この期間の候補はありません。" /> :
        <CandidateRows rows={page.intervals.slice(0, shown)} timeZone={report.context.timeZone} onSelect={setSelectedId} listRef={list} />}
      {more}
      {selectedId && <CandidateDetail key={selectedId} row={page.intervals.find(row => identity(row) === selectedId)}
        report={report} status={status} refresh={retry} period={period} onBack={() => setSelectedId(null)} />}
    </>}
  </>;
}
