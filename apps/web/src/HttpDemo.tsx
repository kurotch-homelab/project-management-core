import { useEffect, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import { Dashboard, type HomeSummary } from "@project-management/core-web/home";
import { WorkPage } from "@project-management/core-web/work";
import { httpSource as source, request } from "./reportApi";

function HttpHome() {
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

  if (failed) return <Alert type="error" action={<Button onClick={() => setAttempt(attempt + 1)}>再試行</Button>}>
    稼働時間を取得できません。
  </Alert>;
  if (!summary) return <p role="status">稼働時間を読み込み中</p>;
  return <Dashboard summary={summary} source={source} />;
}

export function HttpDemo({ params }: { params: URLSearchParams }) {
  const month = params.get("month");
  if (params.get("view") === "work" && month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return <WorkPage source={source} initialMonth={month} initialAdjustOnly={params.get("filter") === "adjust"} demo="http" />;
  }
  return <HttpHome />;
}
