import { useEffect, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import { Dashboard, type HomeSummary } from "@project-management/core-web/home";
import { VersionConflict, WorkPage, type Contract, type MonthlyWork, type WorkSource } from "@project-management/core-web/work";

async function request<T>(path: string, init?: RequestInit) {
  const response = await fetch(path, {
    ...init, mode: "same-origin", cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
  if (init?.method === "PUT" && response.status === 409) throw new VersionConflict();
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return { data: await response.json() as T, headers: response.headers };
}

const source: WorkSource = {
  async readMonth(month) {
    const { data, headers } = await request<MonthlyWork>(`/v1/monthly-contracts?month=${encodeURIComponent(month)}`);
    const editScope = headers.get("Contract-Edit-Scope");
    if (!editScope || !/^[0-9a-f]{64}$/.test(editScope) || data.month !== month
      || data.clients.some(client => client.contract.month !== month)) throw new Error("Invalid monthly contract response");
    return { ...data, clients: data.clients.map(client => ({ ...client, editScope })) };
  },
  async saveContract(change, editScope) {
    if (!editScope) throw new VersionConflict();
    const { data } = await request<Contract>("/v1/monthly-contracts", {
      method: "PUT", headers: { "Content-Type": "application/json", "Contract-Edit-Scope": editScope },
      body: JSON.stringify(change),
    });
    return data;
  },
  projectName: id => id ?? "案件未割当",
};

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
