import { useEffect, useId, useRef, useState } from "react";
import Button from "@cloudscape-design/components/button";
import FormField from "@cloudscape-design/components/form-field";
import SpaceBetween from "@cloudscape-design/components/space-between";
import type { ReportJob } from "../../core-server/reports/postgres";

interface Props { clientId: string; extensionId: string; months: string[]; stamp: string; version: number }
const labels = { pending: "処理中", completed: "完了", failed: "作成に失敗しました", denied: "利用許可が変更されました" };

function DraftHistory({ url, stamp, version }: { url: string; stamp: string; version: number }) {
  const [jobs, setJobs] = useState<ReportJob[]>([]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const pending = useRef<string | null>(null);
  const submission = useRef<AbortController | null>(null);
  useEffect(() => () => submission.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    setJobs([]);
    setBusy(true);
    setMessage("");
    void (async () => {
      try {
        const response = await fetch(url, { headers: { "Extension-View-Scope": stamp },
          cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error();
        const data: { jobs: ReportJob[] } = await response.json();
        if (!controller.signal.aborted) setJobs(data.jobs);
      } catch {
        if (!controller.signal.aborted) setMessage("下書きの履歴を取得できません。");
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    })();
    return () => controller.abort();
  }, [url, stamp, revision]);

  async function create() {
    if (submission.current || busy) return;
    pending.current ??= crypto.randomUUID();
    const controller = new AbortController();
    submission.current = controller;
    setBusy(true);
    try {
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json",
        "Extension-View-Scope": stamp }, body: JSON.stringify({ id: pending.current, settingVersion: version }),
        signal: controller.signal });
      if (!response.ok) throw new Error();
      if (!controller.signal.aborted) {
        pending.current = null;
        setRevision(r => r + 1);
      }
    } catch {
      if (!controller.signal.aborted) {
        setJobs([]);
        setMessage("受付を確認できません。設定を再読み込みするか、同じ依頼を再試行してください。");
        setBusy(false);
      }
    } finally { submission.current = null; }
  }

  return <SpaceBetween size="xs">
    <Button disabled={busy} onClick={() => void create()}>{pending.current ? "同じ依頼を再試行" : "下書きを作成"}</Button>
    <Button disabled={busy} onClick={() => setRevision(r => r + 1)}>下書きの履歴を更新</Button>
    {message && <p role="alert">{message}</p>}
    {jobs.length > 0 && <ul>{jobs.map(job => <li key={job.id}>
      {labels[job.state]}{job.original && <>　版 {job.original.version}（採用 {job.original.included} 件、除外 {job.original.excluded} 件）
        <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{job.original.body}</p></>}
    </li>)}</ul>}
  </SpaceBetween>;
}

export function ReportDrafts({ clientId, extensionId, months, stamp, version }: Props) {
  const id = useId();
  const [month, setMonth] = useState(months[0]);
  const [daily, setDaily] = useState(false);
  const [date, setDate] = useState(month + "-01");
  const period = daily ? date : month;
  const url = ["/v1/reports", clientId, extensionId, period].map((part, i) => i ? encodeURIComponent(part) : part).join("/");
  return <SpaceBetween size="xs">
    <FormField label="報告の種類" controlId={id + "-kind"}><select id={id + "-kind"} value={daily ? "day" : "month"}
      onChange={e => setDaily(e.target.value === "day")}><option value="month">月報</option><option value="day">日報</option></select></FormField>
    <FormField label="報告の対象月" controlId={id + "-month"}><select id={id + "-month"} value={month}
      onChange={e => { setMonth(e.target.value); setDate(e.target.value + "-01"); }}>
      {months.map(m => <option key={m}>{m}</option>)}</select></FormField>
    {daily && <FormField label="報告の対象日" controlId={id + "-day"}>
      <input id={id + "-day"} type="date" value={date} onChange={e => setDate(e.target.value)} />
    </FormField>}
    {period && period.slice(0, 7) === month ? <DraftHistory key={url} url={url} stamp={stamp} version={version} />
      : <p role="status">対象月の日付を選んでください。</p>}
  </SpaceBetween>;
}
