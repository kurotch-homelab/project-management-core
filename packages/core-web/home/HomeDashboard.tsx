import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type Ref } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import ContentLayout from "@cloudscape-design/components/content-layout";
import Header from "@cloudscape-design/components/header";
import Icon from "@cloudscape-design/components/icon";
import SpaceBetween from "@cloudscape-design/components/space-between";
import { useSite } from "../shell/context";
import { Steady } from "../shell/Steady";
import { ServiceStatus } from "../src/ServiceStatus";
import { estimate } from "../src/duration";
import { EmptyState, Loading, Notice } from "../src/states";
import { CandidateRows, Details, type Selection } from "./Details";
import { candidatesIn, duration, summary as exampleSummary, type Client } from "./demo";
import { CandidatePanel, CandidateRows as OwnerCandidateRows, CandidateStatus, type CandidateReport } from "../candidates/Candidates";
import { PendingRegistrations, RegistrationCheck, useRegistration } from "../candidates/Registration";
import { ClientDetails } from "../work/WorkPage";
import { periods, type HomeSummary, type Period, type PeriodSummary } from "./summary";
import { demoWorkSource } from "../work/demo";
import type { WorkSource } from "../work/contracts";
import { useMonthlyWork } from "../work/useMonthlyWork";
import { forecastGuidance } from "../work/assessment";
import { forecastLabel } from "../work/forecastLabel";
import { UnattributedNotice } from "../work/UnattributedNotice";
import "./home.css";

export type { HomeSummary } from "./summary";

const defaultSource = demoWorkSource();

function PeriodCard({ period, values, review, onSelect }: {
  period: Period; values: PeriodSummary; review: boolean; onSelect: (selection: Selection) => void;
}) {
  const baselineId = useId();
  const { actual, baselineSeconds, candidates } = values;
  const label = periods[period];
  const percent = actual.seconds === null ? null : 100 * actual.seconds / baselineSeconds;
  const actualLabel = actual.seconds === null ? "取得できません" : duration(actual.seconds);
  const candidateLabel = candidates.seconds !== null ? duration(candidates.seconds)
    : candidates.status === "unattributed" ? "取引先別に集計できません"
    : candidates.status === "unconnected" ? "未接続" : "取得できません";
  return (
    <section className="home-period" aria-label={label}>
      <h3>{label}</h3>
      <Steady id={"period-" + period}><div className="home-metrics">
        <button type="button" className="home-actual" aria-label={`${label}の実績 ${actualLabel}`}
          aria-describedby={baselineId}
          onClick={() => onSelect({ kind: "actual", period })}>
          <span>請求実績</span>
          <strong>{actualLabel}</strong>
          <span id={baselineId}>基準 {duration(baselineSeconds)}</span>
        </button>
        {percent === null ? <span>稼働率 取得できません</span> : <div className="home-rate" style={{ "--rate": `${Math.min(100, percent)}%` } as CSSProperties}>
          <span>稼働率<strong>{percent.toLocaleString("ja-JP", { maximumFractionDigits: 1 })}%</strong></span>
        </div>}
      </div>
      {review ? <button type="button" className="home-row home-pending" aria-label={`${label}の未登録 ${candidateLabel}`}
        onClick={() => onSelect({ kind: "candidates", period })}>
        未登録 <strong>{candidateLabel}</strong><Icon name="angle-right" />
      </button> : <div className="home-pending home-candidate-total">未登録 <strong>{candidateLabel}</strong></div>}</Steady>
    </section>
  );
}

function ClientRow({ client, onSelect, buttonRef }: {
  client: Client; onSelect: () => void; buttonRef?: Ref<HTMLButtonElement>;
}) {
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
      <button ref={buttonRef} type="button" className="home-row home-client" onClick={onSelect}
        aria-label={`${client.clientName}の案件内訳`}
        aria-describedby={`${infoId}-forecast ${infoId}-values ${infoId}-remaining`}>
        <span className="home-client-title">
          <strong>{client.clientName}</strong>
          <span id={`${infoId}-forecast`} className={forecast.status === "belowMinimum" ? "home-under" : forecast.status === "aboveMaximum" ? "home-over" : undefined}>
            {forecastLabel(forecast)}
          </span>
          <Icon name="angle-right" />
        </span>
        <span className="home-contract-bar" style={bar} aria-hidden="true">
          {maximum !== null && <i />}
        </span>
        <span id={`${infoId}-values`} className="home-client-values">
          <span>実績 <b>{actual.seconds === null ? "取得できません" : duration(actual.seconds)}</b></span>
          <span>見込み <b>{forecast.seconds === null ? forecastLabel(forecast) : estimate(forecast.seconds)}</b></span>
          <span>{maximum === null ? "上限なし" : <>上限 <b>{duration(maximum)}</b></>}</span>
        </span>
        <span id={`${infoId}-remaining`} className="home-client-remaining">
          {forecastGuidance(client) && <span>{forecastGuidance(client)}</span>}
          {neededToMinimumSeconds !== null && <span>下限まで {duration(neededToMinimumSeconds)}</span>}
          {remainingToMaximumSeconds !== null && <span>上限まで {duration(remainingToMaximumSeconds)}</span>}
        </span>
      </button>
    </li>
  );
}

export function HomeDashboard({ demo, source = defaultSource }: { demo: boolean; source?: WorkSource }) {
  const { demoHref } = useSite();
  if (!demo) return <ContentLayout header={<Header variant="h1">稼働の概要</Header>}>
    <div className="home-stack">
      <Container>
        <EmptyState title="このサーバーでは本人用の画面を利用できません"
          action={demoHref && <Button href={demoHref}>稼働デモを開く</Button>}>
          公開仕様の架空データで、今日・今週・今月の実績と未登録候補を確認できます。
        </EmptyState>
      </Container>
      <ServiceStatus />
    </div>
  </ContentLayout>;
  return <Dashboard summary={exampleSummary} source={source} example />;
}

export function Dashboard({ summary, source, example = false, owner = false, candidateReport = null, retryCandidates }: {
  summary: HomeSummary; source: WorkSource; example?: boolean; owner?: boolean; candidateReport?: CandidateReport | null; retryCandidates?: () => void;
}) {
  const registration = useRegistration(owner ? candidateReport : null);
  const month = summary.periods.month.startDate.slice(0, 7);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [ownerSelection, setOwnerSelection] = useState<{ period: Period } | { id: string } | null>(null);
  function select(item: Selection) {
    if (owner && item.kind === "candidates") setOwnerSelection({ period: item.period });
    else setSelection(item);
  }
  const selectedRow = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const listHeading = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (selection === null && returnFocus.current) {
      returnFocus.current.focus();
      returnFocus.current = null;
    }
  }, [selection]);
  const { data, failed, refreshing, refresh } = useMonthlyWork(source, month);
  const selectedId = selection?.kind === "client" ? selection.client.contract.clientId : null;
  const selectedClient = data?.clients.find(row => row.contract.clientId === selectedId);
  const monthCandidates = example ? candidatesIn("month") : [];
  const count = example ? monthCandidates.length : candidateReport?.status === "available" ? candidateReport.periods.month.intervals.length : null;
  const site = useSite();
  const workUrl = site.href("work", example ? undefined : { month });
  const adjustUrl = example ? null : site.href("work", { month, filter: "adjust" });
  const connectionsUrl = site.href("connections");
  const title = owner ? "" : example ? "ブラウザー内デモ · " : "一時 DB のデモ · ";
  const updatedAt = new Intl.DateTimeFormat("ja-JP", {
    timeZone: summary.context.timeZone, dateStyle: "medium", timeStyle: "short",
  }).format(new Date(summary.context.asOf));

  return (
    <div className="home-dashboard"><ContentLayout header={<Steady id="header"><Header variant="h1" description={`${title}更新 ${updatedAt}（${summary.context.timeZone === "Asia/Tokyo" ? "日本時間" : summary.context.timeZone}）`}
        actions={(example || owner) && <button type="button" className="home-review" onClick={() => select({ kind: "candidates", period: "month" })}>
          未登録を確認{count !== null && `（${count}件）`}<Icon name="arrow-right" />
        </button>}>
        稼働の概要
      </Header></Steady>}><div className="home-stack">
      <Notice>{owner && summary.periods.month.actual.seconds === null && <Alert type="error" action={<SpaceBetween direction="horizontal" size="xs">
        {connectionsUrl && <Button href={connectionsUrl}>接続を確認</Button>}<Button onClick={retryCandidates}>再試行</Button>
      </SpaceBetween>}>請求実績を取得できません。</Alert>}</Notice>
      <Container header={<Header variant="h2">稼働時間</Header>}>
        <div className="home-periods">
          {(["today", "week", "month"] as const).map((period) => (
            <PeriodCard key={period} period={period} values={summary.periods[period]} review={example || owner} onSelect={select} />
          ))}
        </div>
      </Container>
      <div className={example || owner ? "home-lower" : undefined}>
        <Container header={<Header variant="h2" description={owner ? month : `${month} · 契約のデモ例`}>
          <span ref={listHeading} tabIndex={-1}>クライアント別の稼働上限</span>
        </Header>}><Steady id="clients">
          {failed && <Alert type="error" action={<Button onClick={refresh}>再試行</Button>}>
            月別契約を取得できません。{data && "前回取得した内容を表示しています。"}
          </Alert>}
          {data && <UnattributedNotice time={data.unattributed} month={month} source={source} />}
          {!data ? (!failed || refreshing) && <Loading>月別契約を読み込み中</Loading>
            : !data.clients.length ? <EmptyState title="取引先がありません">時間記録サービスに取引先を登録すると、ここに並びます。</EmptyState> : (
              <ul className="home-list">
                {data.clients.map((client) => (
                  <ClientRow key={client.contract.clientId} client={client}
                    buttonRef={selectedId === client.contract.clientId ? selectedRow : undefined}
                    onSelect={() => setSelection({ kind: "client", client })} />
                ))}
              </ul>
            )}
        </Steady></Container>
        {owner && retryCandidates && <Container header={<Header variant="h2" description="今月の直近3件">未登録の候補</Header>}>
          <Steady id="candidates">{candidateReport?.status === "available" && (count === 0 ? <EmptyState title="今月の候補はありません。" /> :
            <OwnerCandidateRows rows={candidateReport.periods.month.intervals.slice(0, 3)} timeZone={candidateReport.context.timeZone} names={source}
              onSelect={id => setOwnerSelection({ id })} />)}</Steady>
          <CandidateStatus report={candidateReport} retry={retryCandidates} />
          <RegistrationCheck report={candidateReport} status={registration} />
          <Steady id="pending"><PendingRegistrations status={registration} timeZone={summary.context.timeZone} names={source} /></Steady>
        </Container>}
        {example && <Container header={<Header variant="h2" description="今月の直近3件">未登録の候補</Header>}>
          <CandidateRows items={monthCandidates.slice(0, 3)}
            onSelect={(candidate) => setSelection({ kind: "candidate", candidate })} />
        </Container>}
      </div>
      <SpaceBetween direction="horizontal" size="xs">
        {workUrl && <Button href={workUrl}>稼働一覧を開く</Button>}
        {adjustUrl && <Button href={adjustUrl}>要調整を開く</Button>}
        {owner && site.demoHref && <Button href={site.demoHref}>稼働デモを開く</Button>}
      </SpaceBetween>
      <ServiceStatus />
      </div></ContentLayout>
      {ownerSelection && retryCandidates && <CandidatePanel selection={ownerSelection} report={candidateReport} status={registration} names={source} retry={retryCandidates}
        onBack={() => setOwnerSelection(null)} />}
      {!example && (selectedClient || (owner && selectedId !== null && !data)) ? <ClientDetails key={selectedId} client={selectedClient} source={source} readFailed={failed} refreshing={refreshing}
        onBack={() => { returnFocus.current = selectedRow.current ?? listHeading.current; setSelection(null); }}
        onRefresh={refresh} onSave={refresh} />
        : selection && (selection.kind !== "client" || !owner) && <Details selection={selection} summary={summary} example={example} source={source} onBack={() => setSelection(null)} />}
    </div>
  );
}
