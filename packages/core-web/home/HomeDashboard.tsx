import { useId, useState, type CSSProperties } from "react";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import Header from "@cloudscape-design/components/header";
import Icon from "@cloudscape-design/components/icon";
import { CandidateRows, Details, type Selection } from "./Details";
import { candidatesIn, duration, periods, summary, type Client, type Period } from "./demo";
import { demoMonth, demoWorkSource } from "../work/demo";
import type { WorkSource } from "../work/contracts";
import { useMonthlyWork } from "../work/useMonthlyWork";
import { assessmentLabel } from "../work/assessment";
import "./home.css";

const defaultSource = demoWorkSource();
const updatedAt = new Intl.DateTimeFormat("ja-JP", {
  timeZone: summary.context.timeZone, dateStyle: "medium", timeStyle: "short",
}).format(new Date(summary.context.asOf));

function PeriodCard({ period, onSelect }: { period: Period; onSelect: (selection: Selection) => void }) {
  const baselineId = useId();
  const { actual, baselineSeconds, candidates } = summary.periods[period];
  const label = periods[period];
  const percent = 100 * actual.seconds / baselineSeconds;
  return (
    <section className="home-period" aria-label={label}>
      <h3>{label}</h3>
      <div className="home-metrics">
        <button type="button" className="home-actual" aria-label={`${label}の実績 ${duration(actual.seconds)}`}
          aria-describedby={baselineId}
          onClick={() => onSelect({ kind: "actual", period })}>
          <span>請求実績</span>
          <strong>{duration(actual.seconds)}</strong>
          <span id={baselineId}>基準 {duration(baselineSeconds)}</span>
        </button>
        <div className="home-rate" style={{ "--rate": `${Math.min(100, percent)}%` } as CSSProperties}>
          <span>稼働率<strong>{percent.toLocaleString("ja-JP", { maximumFractionDigits: 1 })}%</strong></span>
        </div>
      </div>
      <button type="button" className="home-row home-pending" aria-label={`${label}の未登録 ${duration(candidates.seconds)}`}
        onClick={() => onSelect({ kind: "candidates", period })}>
        未登録 <strong>{duration(candidates.seconds)}</strong><Icon name="angle-right" />
      </button>
    </section>
  );
}

function ClientRow({ client, onSelect }: { client: Client; onSelect: () => void }) {
  const infoId = useId();
  const { contract, actual, forecast, remainingToMaximumSeconds, neededToMinimumSeconds } = client;
  const maximum = contract.maximumSeconds;
  const scale = Math.max(actual.seconds ?? 0, forecast.seconds ?? 0, maximum ?? 0, 1);

  const bar = {
    "--actual": `${100 * (actual.seconds ?? 0) / scale}%`,
    "--forecast": `${100 * (forecast.seconds ?? 0) / scale}%`,
    "--limit": `${100 * (maximum ?? 0) / scale}%`,
  } as CSSProperties;

  return (
    <li>
      <button type="button" className="home-row home-client" onClick={onSelect}
        aria-label={`${client.clientName}の案件内訳`}
        aria-describedby={`${infoId}-forecast ${infoId}-values ${infoId}-remaining`}>
        <span className="home-client-title">
          <strong>{client.clientName}</strong>
          <span id={`${infoId}-forecast`} className={forecast.status === "belowMinimum" ? "home-under" : forecast.status === "aboveMaximum" ? "home-over" : undefined}>
            {assessmentLabel(forecast)}
          </span>
          <Icon name="angle-right" />
        </span>
        <span className="home-contract-bar" style={bar} aria-hidden="true">
          {maximum !== null && <i />}
        </span>
        <span id={`${infoId}-values`} className="home-client-values">
          <span>実績 <b>{actual.seconds === null ? "取得できません" : duration(actual.seconds)}</b></span>
          <span>見込み <b>{forecast.seconds === null ? assessmentLabel(forecast) : duration(forecast.seconds)}</b></span>
          <span>{maximum === null ? "上限なし" : <>上限 <b>{duration(maximum)}</b></>}</span>
        </span>
        <span id={`${infoId}-remaining`} className="home-client-remaining">
          {neededToMinimumSeconds !== null && <span>下限まで {duration(neededToMinimumSeconds)}</span>}
          {remainingToMaximumSeconds !== null && <span>上限まで {duration(remainingToMaximumSeconds)}</span>}
        </span>
      </button>
    </li>
  );
}

export function HomeDashboard({ demo, source = defaultSource }: { demo: boolean; source?: WorkSource }) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const { data, failed, refresh } = useMonthlyWork(demo ? source : null, demoMonth);
  if (!demo) return (
    <section className="home-dashboard">
      <Container header={<Header variant="h1">稼働の概要</Header>}>
        <p>公開仕様の架空データで、今日・今週・今月の実績と未登録候補を確認できます。</p>
        <Button href="?demo">稼働デモを開く</Button>
      </Container>
    </section>
  );
  const monthCandidates = candidatesIn("month");

  return (
    <div className="home-dashboard">
      <Header variant="h1" description={`デモ · 更新 ${updatedAt}（日本時間）`}
        actions={<button type="button" className="home-review" onClick={() => setSelection({ kind: "candidates", period: "month" })}>
          未登録を確認（{monthCandidates.length}件）<Icon name="arrow-right" />
        </button>}>
        稼働の概要
      </Header>
      <Container header={<Header variant="h2">稼働時間</Header>}>
        <div className="home-periods">
          {(["today", "week", "month"] as const).map((period) => (
            <PeriodCard key={period} period={period} onSelect={setSelection} />
          ))}
        </div>
      </Container>
      <div className="home-lower">
        <Container header={<Header variant="h2" description={`${demoMonth} · 契約のデモ例`}>クライアント別の稼働上限</Header>}>
          {failed ? <p>月別契約を取得できません。<Button onClick={refresh}>再試行</Button></p>
            : !data ? <p role="status">月別契約を読み込み中</p> : (
              <ul className="home-list">
                {data.clients.map((client) => (
                  <ClientRow key={client.contract.clientId} client={client}
                    onSelect={() => setSelection({ kind: "client", client })} />
                ))}
              </ul>
            )}
        </Container>
        <Container header={<Header variant="h2" description="今月の直近3件">未登録の候補</Header>}>
          <CandidateRows items={monthCandidates.slice(0, 3)}
            onSelect={(candidate) => setSelection({ kind: "candidate", candidate })} />
        </Container>
      </div>
      <div><Button href="?demo&view=work">稼働一覧を開く</Button></div>
      {selection && <Details selection={selection} onBack={() => setSelection(null)} />}
    </div>
  );
}
