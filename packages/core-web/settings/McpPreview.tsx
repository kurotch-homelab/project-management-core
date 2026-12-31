import { useEffect, useState } from "react";
import Header from "@cloudscape-design/components/header";
import FormField from "@cloudscape-design/components/form-field";
import Select from "@cloudscape-design/components/select";
import { forecastLabel } from "../work/forecastLabel";
import type { MonthlyWork } from "../work/contracts";
import { periods, type HomeSummary } from "../home/summary";
import { duration, estimate } from "../src/duration";
import type { McpAllowedClient as AllowedClient } from "@project-management/core-server";

export function McpPreview({ clients, tag }: { clients: AllowedClient[]; tag: string }) {
  const [alias, setAlias] = useState(clients[0]?.alias);
  const [values, setValues] = useState<{ summary: HomeSummary; monthly: MonthlyWork } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const options = { cache: "no-store" as const, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]) };
    async function read(path: string) {
      const response = await fetch(path, options);
      if (!response.ok) throw new Error();
      return response.json();
    }
    async function refresh() {
      const client = clients.find(c => c.alias === alias);
      if (!client) throw new Error();
      const scope = new URLSearchParams(clients.map(c => ["clientId", c.clientId]));
      const summary: HomeSummary = await read("/v1/time-summary?" + scope);
      const monthly: MonthlyWork = await read("/v1/monthly-contracts?" + new URLSearchParams({
        month: summary.periods.month.startDate.slice(0, 7), clientId: client.clientId, basis: "selectedClients",
      }));
      const current = await fetch("/v1/mcp-settings", options);
      if (!current.ok || current.headers.get("ETag") !== tag) throw new Error();
      if (!controller.signal.aborted) setValues({ summary, monthly });
    }
    setValues(null);
    setFailed(false);
    void refresh().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [alias, clients, tag]);
  const client = values?.monthly.clients[0];
  return <section aria-label="共有範囲の集計">
    <Header variant="h2">共有範囲の集計</Header>
    <p>対象　{clients.map(c => c.alias).join("、")}</p>
    {clients.length > 1 && <FormField label="見込みの対象" controlId="forecast-alias">
      <Select controlId="forecast-alias" selectedOption={{ value: alias, label: alias }}
        options={clients.map(c => ({ value: c.alias, label: c.alias }))}
        onChange={({ detail }) => { setValues(null); setAlias(detail.selectedOption.value!); }} />
    </FormField>}
    {failed ? <p role="alert">共有範囲の集計を取得できません。</p> : !values ? <p role="status">集計を確認中</p> : <>
      <p>集計時刻　<time dateTime={values.summary.context.asOf}>{values.summary.context.asOf}</time></p>
      {Object.entries(periods).map(([key, label]) => {
        const { actual, baselineSeconds, candidates } = values.summary.periods[key as keyof typeof periods];
        const rate = actual.seconds === null ? null : 100 * actual.seconds / baselineSeconds;
        return <p key={key}>{label}　実績 {actual.seconds === null ? "取得できません" : duration(actual.seconds)} ／ 基準 {duration(baselineSeconds)}
         　稼働率 {rate === null ? "取得できません" : rate.toLocaleString("ja-JP", { maximumFractionDigits: 1 }) + "%"}
         　未登録候補 {candidates.status === "unattributed" ? "取引先別に集計できません"
            : candidates.status === "unconnected" ? "端末未接続" : "取得できません"}</p>;
      })}
      {client && <p>{alias}　{values.monthly.month} 月末見込み {client.forecast.seconds === null ? "" : estimate(client.forecast.seconds)}　{forecastLabel(client.forecast)}</p>}
    </>}
  </section>;
}
