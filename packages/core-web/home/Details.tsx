import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import Button from "@cloudscape-design/components/button";
import Header from "@cloudscape-design/components/header";
import Icon from "@cloudscape-design/components/icon";
import {
  candidatesIn, clientName, duration, periods, projectName, summary, timeRange,
  type Breakdown, type Candidate, type Client, type Period,
} from "./demo";

export type Selection =
  | { kind: "actual" | "candidates"; period: Period }
  | { kind: "client"; client: Client }
  | { kind: "candidate"; candidate: Candidate };

function DetailPanel({ title, children, onBack }: { title: string; children: ReactNode; onBack: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog className="home-detail" ref={dialog} aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onBack();
      }}>
      <div className="home-detail-head">
        <h2 id={titleId}>{title}</h2>
        <Button iconName="angle-left" onClick={onBack}>戻る</Button>
      </div>
      {children}
    </dialog>
  );
}

export function CandidateRows({ items, onSelect }: { items: Candidate[]; onSelect: (item: Candidate) => void }) {
  return (
    <ul className="home-list">
      {items.map((item, index) => {
        const date = item.start.slice(0, 10);
        return (
          <li key={item.id}>
            {date !== items[index - 1]?.start.slice(0, 10) && <div className="home-date">{date}</div>}
            <button type="button" className="home-row home-candidate" onClick={() => onSelect(item)}
              aria-label={`${date} ${timeRange(item)} ${projectName(item.projectId)}の候補`}>
              <span>{timeRange(item)}</span>
              <strong>{projectName(item.projectId)}</strong>
              <Icon name="angle-right" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function CandidateDetail({ candidate, onBack }: { candidate: Candidate; onBack: () => void }) {
  return (
    <DetailPanel title="未登録候補の詳細" onBack={onBack}>
      <dl className="home-facts">
        <dt>日付</dt><dd>{candidate.start.slice(0, 10)}</dd>
        <dt>作業時間帯</dt><dd>{timeRange(candidate)}（日本時間）</dd>
        <dt>案件</dt><dd>{projectName(candidate.projectId)}</dd>
      </dl>
    </DetailPanel>
  );
}

function ActualRows({ rows }: { rows: Breakdown }) {
  return (
    <table className="home-breakdown">
      <caption>日別・案件別の請求実績</caption>
      <thead><tr><th>日付</th><th>取引先・案件</th><th>実績</th></tr></thead>
      <tbody>{rows.map((row) => (
        <tr key={JSON.stringify([row.date, row.clientId, row.projectId])}>
          <td>{row.date}</td>
          <td>{clientName(row.clientId)}・{projectName(row.projectId)}</td>
          <td>{duration(row.seconds)}</td>
        </tr>
      ))}</tbody>
    </table>
  );
}

export function Details({ selection, onBack }: { selection: Selection; onBack: () => void }) {
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  if (selection.kind === "candidate") return <CandidateDetail candidate={selection.candidate} onBack={onBack} />;
  if (selection.kind === "client") {
    const { clientName, contract, actual } = selection.client;
    return (
      <DetailPanel title={`${clientName}の案件内訳`} onBack={onBack}>
        <Header variant="h3">{contract.month} · 実績 {duration(actual.seconds)}</Header>
        <ActualRows rows={actual.breakdown} />
      </DetailPanel>
    );
  }

  const period = summary.periods[selection.period];
  const isActual = selection.kind === "actual";
  return (
    <DetailPanel title={`${periods[selection.period]}の${isActual ? "実績内訳" : "未登録候補"}`} onBack={onBack}>
      <p>合計 <strong>{duration(isActual ? period.actual.seconds : period.candidates.seconds)}</strong></p>
      {isActual ? <ActualRows rows={period.actual.breakdown} /> : (
        <CandidateRows items={candidatesIn(selection.period)} onSelect={setCandidate} />
      )}
      {candidate && <CandidateDetail candidate={candidate} onBack={() => setCandidate(null)} />}
    </DetailPanel>
  );
}
