import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button, { type ButtonProps } from "@cloudscape-design/components/button";
import Checkbox from "@cloudscape-design/components/checkbox";
import Container from "@cloudscape-design/components/container";
import ContentLayout from "@cloudscape-design/components/content-layout";
import DatePicker from "@cloudscape-design/components/date-picker";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import { useSite } from "../shell/context";
import { DetailPanel } from "../src/DetailPanel";
import { EmptyState } from "../src/states";
import { UnattributedNotice } from "./UnattributedNotice";
import { duration, estimate } from "../src/duration";
import { useMonthlyWork } from "./useMonthlyWork";
import { adjustmentFilter, forecastGuidance, isUndetermined } from "./assessment";
import { forecastLabel } from "./forecastLabel";
import { ContractEditor, type EditTarget } from "./ContractEditor";
import type { ClientWork, Contract, MonthlyWork, WorkSource } from "./contracts";
import "../home/home.css";
import "./work.css";

function limits({ minimumSeconds, maximumSeconds, version }: Contract) {
  if (version === 0) return "契約未設定";
  if (minimumSeconds === null && maximumSeconds === null) return "上下限なし";
  return [minimumSeconds === null ? null : `下限 ${duration(minimumSeconds)}`,
    maximumSeconds === null ? null : `上限 ${duration(maximumSeconds)}`].filter(Boolean).join(" · ");
}

const indicators = {
  belowMinimum: "warning", aboveMaximum: "error", within: "success", noLimits: "stopped",
  preparing: "pending", unavailable: "error", pastMonth: "stopped",
} as const;

function Assessment({ forecast }: Pick<ClientWork, "forecast">) {
  return <StatusIndicator type={indicators[forecast.status]}>{forecastLabel(forecast)}</StatusIndicator>;
}

function Metrics({ client }: { client: ClientWork }) {
  const { actual, forecast, contract, neededToMinimumSeconds, remainingToMaximumSeconds } = client;
  return (
    <dl className="work-metrics">
      <div><dt>請求実績</dt><dd>{actual.seconds === null ? "取得できません" : duration(actual.seconds)}
        {neededToMinimumSeconds !== null && <small>下限まで {duration(neededToMinimumSeconds)}</small>}
        {remainingToMaximumSeconds !== null && <small>上限まで {duration(remainingToMaximumSeconds)}</small>}
      </dd></div>
      {forecast.status !== "pastMonth" && <div><dt>月末見込み</dt><dd>
        {forecast.seconds === null ? forecastLabel(forecast) : estimate(forecast.seconds)}
      </dd></div>}
      <div><dt>月別契約</dt><dd>{limits(contract)}</dd></div>
    </dl>
  );
}

function ClientReport({ client, source, readFailed, refreshing, onEdit, onRefresh }: {
  client?: ClientWork; source: WorkSource; readFailed: boolean; refreshing: boolean;
  onEdit(target: ClientWork): void; onRefresh(): Promise<MonthlyWork | null>;
}) {
  const projectInputId = useId();
  const [project, setProject] = useState("all");
  if (!client) return null;
  const rows = client.actual.breakdown;
  const projects = [...new Set(rows?.map((row) => row.projectId))];
  const filtered = rows?.filter((row) => project === "all" || JSON.stringify(row.projectId) === project);
  return (
    <>
      <div className="work-row-head">
        <Assessment forecast={client.forecast} />
        {!readFailed && isUndetermined(client) && <Button onClick={onRefresh}>再試行</Button>}
      </div>
      <Metrics client={client} />
      {forecastGuidance(client) && <p>{forecastGuidance(client)}</p>}
      {client.forecast.seconds !== null && client.actual.seconds !== null && <section aria-label="月末見込みの根拠">
        {client.forecastSample && <p>{client.forecastSample.method === "weekday"
          ? "直近2週間の曜日ごとの実績から計算" : "今月の完了した日の平均実績から計算"}
          （{client.forecastSample.from} 〜 {client.forecastSample.through}）</p>}
        {client.projectForecasts?.some(row => row.historyDays !== undefined) && <p>履歴の短い案件：{client.projectForecasts
          .flatMap(row => row.historyDays === undefined ? [] : `${source.projectName(row.projectId)}（${row.historyDays}日分）`).join("、")}</p>}
        {!client.forecastSample && client.projectForecasts && client.forecast.seconds === client.actual.seconds &&
          <p>月末までの配分がないため、見込みは登録済みの実績と同じです。</p>}
        <p>集計時点の実績 {duration(client.actual.seconds)} ＋ 月末までの見込み {estimate(client.forecast.seconds - client.actual.seconds)}</p>
      </section>}
      {refreshing && <p role="status">月別契約を再取得中</p>}
      <Button disabled={refreshing || readFailed} onClick={() => onEdit(client)}>月別契約を編集</Button>
      <h3>案件・日別の請求実績</h3>
      {rows === null ? <Alert type="error">
        {client.clientName}の請求実績を取得できません。
      </Alert> : rows.length === 0 ? <p>登録済みの請求実績はありません。</p> : <>
        <div className="work-control"><label htmlFor={projectInputId}>案件</label>
          <select id={projectInputId} value={project} onChange={(event) => setProject(event.target.value)}>
            <option value="all">すべての案件</option>
            {projects.map((id) => <option key={JSON.stringify(id)} value={JSON.stringify(id)}>{source.projectName(id)}</option>)}
          </select>
        </div>
        <table className="home-breakdown" aria-label="案件・日別の請求実績">
          <thead><tr><th>日付</th><th>案件</th><th>請求実績</th></tr></thead>
          <tbody>{filtered?.map((row) => <tr key={JSON.stringify([row.date, row.projectId])}>
            <td>{row.date}</td><td>{source.projectName(row.projectId)}</td><td>{duration(row.seconds)}</td>
          </tr>)}</tbody>
        </table>
      </>}
    </>
  );
}

export function ClientDetails({ client, source, readFailed, refreshing, onBack, onRefresh, onSave }: {
  client?: ClientWork; source: WorkSource; readFailed: boolean; refreshing: boolean;
  onBack(): void; onRefresh(): Promise<MonthlyWork | null>; onSave(): void;
}) {
  const [editing, setEditing] = useState<EditTarget | null>(null);
  const backButton = useRef<ButtonProps.Ref>(null);
  const returnAfterSave = useRef(false);
  useLayoutEffect(() => {
    if (editing) return;
    // Saving disables the editor's trigger. A successful retry can also remove its focused button.
    if (returnAfterSave.current || document.activeElement === document.body) backButton.current?.focus();
    returnAfterSave.current = false;
  }, [editing, refreshing, readFailed]);
  const title = client ?? editing;
  return (
    <DetailPanel title={title ? `${title.clientName} · ${title.contract.month} の内訳` : "月別契約の内訳"}
      onBack={onBack} backButtonRef={backButton}>
      {readFailed && <Alert type="error" action={<Button onClick={onRefresh}>再試行</Button>}>
        最新の内訳を取得できません。{client && "前回取得した内容を表示しています。"}
      </Alert>}
      {!client && refreshing && <p role="status">月別契約を再取得中</p>}
      <ClientReport client={client} source={source} readFailed={readFailed} refreshing={refreshing}
        onEdit={({ clientName, contract, editScope }) => setEditing({ clientName, contract, editScope })}
        onRefresh={onRefresh} />
      {editing && <ContractEditor client={editing} source={source} readFailed={readFailed} readPending={!!source.owner && refreshing}
        onBack={() => setEditing(null)}
        onRefresh={onRefresh} onSaved={() => { returnAfterSave.current = true; setEditing(null); onSave(); }} />}
    </DetailPanel>
  );
}

function MonthList({ month, adjustOnly, source, asked, onAnswered }: {
  month: string; adjustOnly: boolean; source: WorkSource;
  /** The client named by the address, until its details are closed. */
  asked: string | null; onAnswered(): void;
}) {
  const { data, failed, refreshing, refresh } = useMonthlyWork(source, month);
  const [selected, setSelected] = useState<string | null>(asked);
  const [notice, setNotice] = useState("");
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  const returnToClient = useRef<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Native dialog dismissal restores the trigger. A later read can remove that focused row.
  const restoreFocusOnRemoval = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return;
    const id = node.value;
    rowButtons.current.set(id, node);
    return () => {
      rowButtons.current.delete(id);
      if (node === document.activeElement) heading.current?.focus();
    };
  }, []);
  useLayoutEffect(() => {
    const id = returnToClient.current;
    if (selected !== null || id === null) return;
    returnToClient.current = null;
    (rowButtons.current.get(id) ?? heading.current)?.focus();
  }, [selected]);
  const filtered = adjustOnly && data ? adjustmentFilter(data.clients) : null;
  const visible = filtered?.visible ?? data?.clients;
  const client = data?.clients.find((item) => item.contract.clientId === selected);
  return (
    <Container header={<h2 className="work-heading" ref={heading} tabIndex={-1}>クライアント別の稼働</h2>}>
      {notice && <p role="status">{notice}</p>}
      {failed && <Alert type="error" action={<Button onClick={refresh}>再試行</Button>}>
        {month}の稼働一覧を取得できません。{data && "前回取得した内容を表示しています。"}
      </Alert>}
      {filtered && filtered.undetermined > 0 && <p role="status">
        要調整 {filtered.adjustments}社 · 判定不能 {filtered.undetermined}社
      </p>}
      {data && <UnattributedNotice time={data.unattributed} month={month} source={source} />}
      {asked !== null && data && !client && <Alert type="info">{source.clientName?.(asked) ?? asked}の稼働は {month} の一覧にありません。</Alert>}
      {!data ? (!failed || refreshing) && <StatusIndicator type="loading">稼働一覧を読み込み中</StatusIndicator>
        : !data.clients.length ? <EmptyState title="この月のデータはありません。">別の対象月を選んでください。</EmptyState>
        : !visible?.length ? <EmptyState title="要調整のクライアントはありません。">「要調整」を外すと、すべての取引先が並びます。</EmptyState>
        : <ul className="home-list">{visible.map((item) => (
          <li key={item.contract.clientId} className="work-row">
            <div className="work-row-head">
              <button ref={restoreFocusOnRemoval} value={item.contract.clientId} type="button" className="work-client" aria-label={`${item.clientName}の内訳`}
                onClick={() => setSelected(item.contract.clientId)}>
                {item.clientName}
              </button>
              <Assessment forecast={item.forecast} />
            </div>
            <Metrics client={item} />
            {forecastGuidance(item) && <p>{forecastGuidance(item)}</p>}
          </li>
        ))}</ul>}
      {(client || (selected !== null && !data && source.owner)) && <ClientDetails key={selected} client={client} source={source} readFailed={failed} refreshing={refreshing} onRefresh={refresh}
        onSave={() => { if (client) setNotice(`${client.clientName} · ${month} の契約を保存しました。`); refresh(); }}
        onBack={() => {
          returnToClient.current = selected;
          setSelected(null);
          onAnswered();
        }} />}
    </Container>
  );
}

export function WorkPage({ source, initialMonth, initialAdjustOnly = false, initialClient = null, demo }: {
  source: WorkSource; initialMonth: string; initialAdjustOnly?: boolean; initialClient?: string | null; demo?: "normal" | "states" | "http";
}) {
  const [month, setMonth] = useState(initialMonth);
  const [enteredMonth, setEnteredMonth] = useState(initialMonth);
  const [adjustOnly, setAdjustOnly] = useState(initialAdjustOnly);
  const [asked, setAsked] = useState(initialClient);
  function answered() {
    if (asked === null) return;
    setAsked(null);
    const url = new URL(location.href);
    url.searchParams.delete("client");
    history.replaceState(history.state, "", url);
  }
  const sampleHref = useSite().href("work", demo === "normal" ? { sample: "states" } : undefined);
  function updateFilter(nextMonth: string, nextAdjustOnly: boolean) {
    setMonth(nextMonth);
    setAdjustOnly(nextAdjustOnly);
    if (!demo || demo === "http") {
      const url = new URL(location.href);
      url.searchParams.set("month", nextMonth);
      if (nextAdjustOnly) url.searchParams.set("filter", "adjust");
      else url.searchParams.delete("filter");
      history.replaceState(history.state, "", url);
    }
  }

  return (
    <div className="home-dashboard work-dashboard"><ContentLayout header={
      <Header variant="h1" description={demo === "http" ? "デモ · 契約の変更は一時データベースに保存します。" : demo && "デモ · 架空の実績と見込みを表示します。契約の変更はこのブラウザーに保存します。"}>稼働一覧</Header>}><div className="home-stack">
      <div className="work-toolbar">
        <FormField label="対象月" controlId="work-month">
          <DatePicker controlId="work-month" granularity="month" format="iso" inputFormat="iso" value={enteredMonth} onChange={({ detail }) => {
            setEnteredMonth(detail.value);
            if (/^\d{4}-(0[1-9]|1[0-2])$/.test(detail.value)) updateFilter(detail.value, adjustOnly);
          }} />
        </FormField>
        <Checkbox checked={adjustOnly} onChange={({ detail }) => updateFilter(month, detail.checked)}>要調整</Checkbox>
      </div>
      <MonthList key={month} month={month} adjustOnly={adjustOnly} source={source} asked={asked} onAnswered={answered} />
      {(demo === "states" || demo === "normal") && sampleHref && <div><Button href={sampleHref}>
        {demo === "states" ? "通常のデモに戻る" : "予測準備中・取得失敗のデモを見る"}
      </Button></div>}
    </div></ContentLayout></div>
  );
}
