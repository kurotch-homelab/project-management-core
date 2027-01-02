import { useState, type Ref } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Header from "@cloudscape-design/components/header";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import { Registration, type Names, type RegistrationStatus } from "./Registration";
import { DetailPanel } from "../src/DetailPanel";
import { useSite } from "../shell/context";
import { Steady } from "../shell/Steady";
import { deviceNames } from "../src/deviceNames";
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

/** Where the work was, and the project suggested for it. */
function place({ workspaces, projectId }: CandidateInterval, names: Names) {
  if (!workspaces.length) return "";
  return workspaces.join("、") + " → " + (projectId === null ? "案件を決めていません" : names.projectName(projectId));
}

export function CandidateRows({ rows, timeZone, names, onSelect, listRef }: {
  rows: CandidateInterval[]; timeZone: string; names: Names; onSelect: (id: string) => void; listRef?: Ref<HTMLUListElement>;
}) {
  const dates = new Intl.DateTimeFormat("ja-JP", { timeZone, dateStyle: "short" });
  const times = new Intl.DateTimeFormat("ja-JP", { timeZone, timeStyle: "medium", hour12: false });
  return <ul className="home-list" ref={listRef}>{rows.map((row, index) => {
    const start = new Date(row.start);
    const date = dates.format(start);
    const time = times.format(start);
    return <li key={identity(row)}>
      {(index === 0 || date !== dates.format(new Date(rows[index - 1].start))) && <div className="home-date">{date}</div>}
      <button type="button" className="home-row home-candidate" aria-label={[`${date} ${time}の候補 ${duration(row.seconds)}`, row.open && "作業中", row.allocated && "時間を分けた候補", place(row, names)].filter(Boolean).join("、")}
        onClick={() => onSelect(identity(row))}>
        <time dateTime={row.start}>{time}</time>
        <strong>{duration(row.seconds)}</strong>
        {row.open && <StatusIndicator type="in-progress">作業中</StatusIndicator>}
        {row.workspaces.length > 0 && <span className="home-candidate-place">{place(row, names)}{row.allocated && "（時間を分けた候補）"}</span>}
      </button>
    </li>;
  })}</ul>;
}

export function CandidateStatus({ report, retry }: { report: CandidateReport | null; retry: () => void }) {
  const devices = useSite().href("devices");
  if (!report) return <Alert type="error" action={<Button onClick={retry}>候補を再取得</Button>}>端末の同期状況と候補を取得できません。</Alert>;
  if (report.status === "unconnected") return <EmptyState title="端末は未接続です。"
    action={devices && <Button href={devices}>端末を追加する画面を開く</Button>}>
    端末を追加すると、未登録の時間が候補として並びます。
  </EmptyState>;
  const names = deviceNames(report.devices, report.context.timeZone);
  return <>
    <Header variant="h3">端末別の同期状況</Header>
    <Steady id="devices"><p>基準時 {local(report.context.asOf, report.context.timeZone)}（{report.context.timeZone}）</p>
    <ul className="home-list">{report.devices.map(device => <li key={device.number}>
      {names.get(device.number)}{/* The delay grows with time. On a line of its own it never needs another one. */}
      <span className="home-line">{device.latestCapture === null ? "連続受領した記録なし" : `最終取得 ${local(device.latestCapture, report.context.timeZone)}`}</span>
      <span className="home-line">{device.lagSeconds === null ? "\u00a0" : `遅延 ${duration(device.lagSeconds)}`}</span>
    </li>)}</ul></Steady>
  </>;
}

function CandidateDetail({ row, report, period, status, names, refresh, onBack }: {
  names: Names; row?: CandidateInterval; report: CandidateReport; period: Period; status?: RegistrationStatus | null; refresh: () => void; onBack: () => void;
}) {
  const timeZone = report.context.timeZone;
  const [outcome, setOutcome] = useState("");
  const devices = useSite().href("devices");
  return <DetailPanel title="未登録候補の詳細" onBack={onBack}>
    {row ? <dl className="home-facts">
      <dt>開始</dt><dd>{local(row.start, timeZone)}</dd>
      <dt>終了</dt><dd>{local(row.end, timeZone)}</dd>
      <dt>候補時間</dt><dd>{duration(row.seconds)}</dd>
      <dt>時間帯</dt><dd>{timeZone}</dd>
      {row.workspaces.length > 0 && <>
        <dt>作業場所</dt><dd>{row.workspaces.join("、")}</dd>
        <dt>提案の案件</dt><dd>{row.projectId === null ? "決めていません" : names.projectName(row.projectId)}</dd>
      </>}
    </dl> : <p>この候補は更新されました。</p>}
    {row?.allocated && <p>同じ時間に複数の作業場所で作業していたため、作業量の比で時間を分けました。開始と終了は目安です。</p>}
    {row && row.workspaces.length > 0 && row.projectId === null && devices &&
      <p><Button href={devices}>作業場所の案件を決める</Button></p>}
    {outcome && <p role="status">{outcome}</p>}
    {row?.open && !outcome && <p><StatusIndicator type="in-progress">作業中</StatusIndicator>
      {" "}まだ時間が増える可能性があるため、登録できません。作業が30分以上止まると登録できます。</p>}
    {row && !row.open && !outcome && (status?.enabled ? <Registration period={period} row={row} report={report} status={status}
      refresh={refresh} settled={message => { setOutcome(message); refresh(); }} />
      : <p>{status === null ? "時間登録の状態を取得できません。" : status ? "時間登録は無効です。" : "登録設定を確認中"}</p>)}
  </DetailPanel>;
}

export function CandidatePanel({ selection, report, status, names, retry, onBack }: {
  names: Names; status?: RegistrationStatus | null;
  selection: OpenCandidate; report: CandidateReport | null; retry: () => void; onBack: () => void;
}) {
  const [period, setPeriod] = useState<Period>("period" in selection ? selection.period : "month");
  if ("id" in selection && report) return <CandidateDetail key={selection.id} names={names} report={report} status={status} refresh={retry} period="month"
    row={report.periods.month.intervals.find(row => identity(row) === selection.id)} onBack={onBack} />;
  return <DetailPanel title={periods[period] + "の未登録候補"} onBack={onBack}>
    <label className="work-control">対象期間<select value={period} onChange={e => setPeriod(e.target.value as Period)}>
      {Object.entries(periods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select></label>
    <CandidateList key={period} period={period} report={report} status={status} names={names} retry={retry} />
    <CandidateStatus report={report} retry={retry} />
  </DetailPanel>;
}

export function CandidateList({ period, report, status, names, retry }: {
  names: Names; period: Period; report: CandidateReport | null; status?: RegistrationStatus | null; retry: () => void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const page = report?.periods[period];
  const { shown, list, more } = useShown(page?.intervals.length ?? 0, 20);
  return <>
    {report?.status === "available" && page && <>
      <p>{page.startDate} から · {page.intervals.length}件 · 合計 {duration(page.seconds!)}</p>
      {page.intervals.length === 0 ? <EmptyState title="この期間の候補はありません。" /> :
        <CandidateRows rows={page.intervals.slice(0, shown)} timeZone={report.context.timeZone} names={names} onSelect={setSelectedId} listRef={list} />}
      {more}
      {selectedId && <CandidateDetail key={selectedId} row={page.intervals.find(row => identity(row) === selectedId)}
        report={report} status={status} names={names} refresh={retry} period={period} onBack={() => setSelectedId(null)} />}
    </>}
  </>;
}
