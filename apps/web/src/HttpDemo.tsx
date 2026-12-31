import { useEffect, useState, type ReactNode } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import ContentLayout from "@cloudscape-design/components/content-layout";
import Header from "@cloudscape-design/components/header";
import { Dashboard, type HomeSummary } from "@project-management/core-web/home";
import { Loading } from "@project-management/core-web/states";
import { WorkPage } from "@project-management/core-web/work";
import { httpSource as source, request } from "./reportApi";

function WithSummary({ title, children }: { title: string; children(summary: HomeSummary): ReactNode }) {
  const [summary, setSummary] = useState<HomeSummary | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setFailed(false);
    request<HomeSummary>("/v1/time-summary").then(({ data }) => {
      if (current) setSummary(data);
    }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [attempt]);

  if (summary && !failed) return children(summary);
  return <ContentLayout header={<Header variant="h1">{title}</Header>}>
    {failed ? <Alert type="error" action={<Button onClick={() => setAttempt(attempt + 1)}>再試行</Button>}>稼働時間を取得できません。</Alert>
      : <Loading>稼働時間を読み込み中</Loading>}
  </ContentLayout>;
}

export function HttpHome() {
  return <WithSummary title="稼働の概要">{summary => <Dashboard summary={summary} source={source} />}</WithSummary>;
}

export function HttpWork() {
  const params = new URLSearchParams(location.search);
  const month = params.get("month");
  const page = (initialMonth: string) =>
    <WorkPage source={source} initialMonth={initialMonth} initialAdjustOnly={params.get("filter") === "adjust"}
      initialClient={params.get("client")} demo="http" />;
  if (month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return page(month);
  return <WithSummary title="稼働一覧">{summary => page(summary.periods.month.startDate.slice(0, 7))}</WithSummary>;
}
