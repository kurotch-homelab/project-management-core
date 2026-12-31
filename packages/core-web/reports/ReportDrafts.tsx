import { ReportEditor } from "./ReportEditor";
import type { ReportEdits } from "./useReportEdits";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import Button from "@cloudscape-design/components/button";
import Alert from "@cloudscape-design/components/alert";
import Box from "@cloudscape-design/components/box";
import DatePicker from "@cloudscape-design/components/date-picker";
import FormField from "@cloudscape-design/components/form-field";
import Select from "@cloudscape-design/components/select";
import SpaceBetween from "@cloudscape-design/components/space-between";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import { useShown } from "../src/useShown";
import type { ReportJob } from "@project-management/core-server";
import "../settings/settings.css";

interface Props { edits: ReportEdits; clientId: string; clientName: string; extensionId: string; months: string[]; stamp: string; version: number }
const labels = { pending: ["in-progress", "処理中"], completed: ["success", "完了"],
  failed: ["error", "作成に失敗しました"], denied: ["stopped", "利用許可が変更されました"] } as const;
const kinds = [{ value: "month", label: "月報" }, { value: "day", label: "日報" }];

// Only the selected period and the UUIDs of unconfirmed or awaited requests belong to the navigation entry.
// The server-issued stamp binds the session, connection, organization and client.
function remembered(key: string): string | null {
  const value: unknown = history.state?.reportDrafts?.[key];
  return typeof value === "string" ? value : null;
}

function remember(key: string, value: string | null) {
  const reportDrafts = { ...history.state?.reportDrafts };
  if (value === null) delete reportDrafts[key];
  else reportDrafts[key] = value;
  history.replaceState({ ...history.state, reportDrafts }, "");
}

interface HistoryProps {
  edits: ReportEdits; extensionId: string; url: string; stamp: string; version: number; client: string; period: string;
}

function DraftHistory({ edits, extensionId, url, stamp, version, client, period }: HistoryProps) {
  const [opened, setOpened] = useState<string | null>(null);
  const [jobs, setJobs] = useState<ReportJob[] | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  const [revision, setRevision] = useState(0);
  const requestKey = JSON.stringify([stamp, version, url]);
  const [pending, setPending] = useState(() => remembered(requestKey));
  // A requested version opens as soon as a read finds it completed, also after the page was reloaded.
  const awaitedKey = requestKey + "/awaited";
  const { shown, list, more } = useShown(jobs?.length ?? 0, 10, (jobs?.findIndex(job => job.id === opened) ?? -1) + 1);
  const submission = useRef<AbortController | null>(null);
  useEffect(() => () => submission.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    setJobs(null);
    setBusy(true);
    setMessage("");
    void (async () => {
      try {
        const response = await fetch(url, { headers: { "Extension-View-Scope": stamp, "Extension-Setting-Version": String(version) },
          cache: "no-store", signal: controller.signal });
        if (!response.ok) {
          if (!controller.signal.aborted && [401, 403, 404, 409].includes(response.status)) edits.delete(extensionId);
          throw new Error();
        }
        const data: { jobs: ReportJob[] } = await response.json();
        if (controller.signal.aborted) return;
        setJobs(data.jobs);
        const draft = edits.get(extensionId);
        if (draft) {
          if (draft.stamp === stamp && draft.version === version && draft.period === period &&
              data.jobs.some(job => job.id === draft.jobId && job.original?.version === draft.originalVersion)) setOpened(draft.jobId);
          else edits.delete(extensionId);
        }
        const awaited = data.jobs.find(job => job.id === remembered(awaitedKey));
        if (awaited && awaited.state !== "pending") {
          remember(awaitedKey, null);
          if (awaited.original && !edits.has(extensionId)) setOpened(awaited.id);
        }
      } catch {
        if (!controller.signal.aborted) setMessage("下書きの履歴を取得できません。");
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    })();
    return () => controller.abort();
  }, [url, stamp, version, revision, period, extensionId, edits, awaitedKey]);

  const invalidate = useCallback((status: number) => {
    if (status !== 503) edits.delete(extensionId);
    setJobs(null);
    setOpened(null);
    setMessage(status === 409 ? "版または設定が変わりました。下書きの履歴を更新してください。"
      : "報告書を表示できません。設定と利用許可を確認して履歴を更新してください。");
  }, [edits, extensionId]);

  async function create() {
    if (submission.current || busy || (!pending && !jobs)) return;
    const id = pending ?? crypto.randomUUID();
    const controller = new AbortController();
    submission.current = controller;
    setOpened(null);
    setBusy(true);
    try {
      remember(requestKey, id);
      setPending(id);
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json",
        "Extension-View-Scope": stamp }, body: JSON.stringify({ id, settingVersion: version }),
        signal: controller.signal });
      if (response.status !== 202) throw new Error();
      if (!controller.signal.aborted) {
        remember(requestKey, null);
        remember(awaitedKey, id);
        setPending(null);
        setRevision(r => r + 1);
      }
    } catch {
      if (!controller.signal.aborted) {
        setJobs(null);
        setMessage("受付を確認できません。再読み込みするか、同じ依頼を再試行してください。");
        setBusy(false);
      }
    } finally { submission.current = null; }
  }

  return <SpaceBetween size="s">
    <SpaceBetween direction="horizontal" size="xs">
      <Button disabled={busy || (!pending && !jobs)} onClick={() => edits.giveUp(extensionId, () => void create())}>
        {pending ? "同じ依頼を再試行" : jobs?.length ? "新しい版を作成" : "下書きを作成"}
      </Button>
      <Button iconName="refresh" disabled={busy} onClick={() => setRevision(r => r + 1)}>下書きの履歴を更新</Button>
    </SpaceBetween>
    {pending && jobs?.some(job => job.id === pending) && <p role="status">前回の依頼は受付済みです。同じ依頼を再試行しても版は増えません。</p>}
    {message && <Alert type="error">{message}</Alert>}
    {!!jobs?.length && <ul className="report-jobs" ref={list}>{jobs.slice(0, shown).map(job => <li key={job.id}>
      <div className="report-job">
        <StatusIndicator type={labels[job.state][0]}>{labels[job.state][1]}</StatusIndicator>
        {job.original && <>
          <Box color="text-body-secondary">版 {job.original.version}（採用 {job.original.included} 件、除外 {job.original.excluded} 件）</Box>
          <Button ariaExpanded={opened === job.id} disabled={busy}
            onClick={() => edits.giveUp(extensionId, () => setOpened(opened === job.id ? null : job.id))}>
            {opened === job.id ? "本文の確認を閉じる" : `原本 ${job.original.version} を確認・編集`}
          </Button>
        </>}
      </div>
      {job.original && <>
        {opened === job.id && !busy && <ReportEditor url={url + "/" + job.id} stamp={stamp} version={version}
          edits={edits} extensionId={extensionId} jobId={job.id} invalidate={invalidate} client={client} period={period} originalVersion={job.original.version} />}</>}
    </li>)}</ul>}
    {more}
  </SpaceBetween>;
}

export function ReportDrafts({ edits, clientId, clientName, extensionId, months, stamp, version }: Props) {
  const id = useId();
  const selectionKey = JSON.stringify([stamp, version, clientId, extensionId]);
  const [selection, setSelection] = useState(() => {
    const saved = remembered(selectionKey);
    const period = saved && /^\d{4}-\d{2}(-\d{2})?$/.test(saved) && months.includes(saved.slice(0, 7)) ? saved : months[0];
    const month = period.slice(0, 7);
    return { month, daily: period.length === 10, date: period.length === 10 ? period : month + "-01" };
  });
  const { month, daily, date } = selection;
  function select(next: typeof selection) {
    edits.giveUp(extensionId, () => {
      setSelection(next);
      if (!next.daily || (next.date.length === 10 && next.date.slice(0, 7) === next.month)) remember(selectionKey, next.daily ? next.date : next.month);
    });
  }
  const period = daily ? date : month;
  const url = ["/v1/reports", clientId, extensionId, period].map((part, i) => i ? encodeURIComponent(part) : part).join("/");
  return <SpaceBetween size="m">
    <SpaceBetween direction="horizontal" size="s">
      <FormField label="報告の種類" controlId={id + "-kind"}>
        <Select controlId={id + "-kind"} selectedOption={kinds[daily ? 1 : 0]} options={kinds}
          onChange={({ detail }) => select({ ...selection, daily: detail.selectedOption.value === "day" })} />
      </FormField>
      <FormField label="報告の対象月" controlId={id + "-month"}>
        <Select controlId={id + "-month"} selectedOption={{ value: month, label: month }}
          options={months.map(value => ({ value, label: value }))}
          onChange={({ detail }) => select({ ...selection, month: detail.selectedOption.value!, date: detail.selectedOption.value + "-01" })} />
      </FormField>
      {daily && <FormField label="報告の対象日" controlId={id + "-day"}>
        <DatePicker controlId={id + "-day"} value={date} format="iso" inputFormat="iso"
          onChange={({ detail }) => select({ ...selection, date: detail.value })} />
      </FormField>}
    </SpaceBetween>
    {period.slice(0, 7) === month && (!daily || /^\d{4}-\d{2}-\d{2}$/.test(period)) ? <DraftHistory edits={edits} extensionId={extensionId} key={url} url={url} stamp={stamp} version={version} client={clientName} period={period} />
      : <p role="status">対象月の日付を選んでください。</p>}
  </SpaceBetween>;
}
