import { ReportEditor } from "./ReportEditor";
import type { ReportEdits, ReportScreen } from "./useReportEdits";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import Button from "@cloudscape-design/components/button";
import Alert from "@cloudscape-design/components/alert";
import Box from "@cloudscape-design/components/box";
import DatePicker from "@cloudscape-design/components/date-picker";
import FormField from "@cloudscape-design/components/form-field";
import Select from "@cloudscape-design/components/select";
import SpaceBetween from "@cloudscape-design/components/space-between";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import { Loading } from "../src/states";
import { useShown } from "../src/useShown";
import type { ReportJob, ReportMethod } from "@project-management/core-server";
import { GenerationDetails } from "./GenerationDetails";
import { changing, jobLabel } from "./generation";
import { ReportAutomation } from "./ReportAutomation";
import { useReportSettings } from "./useReportSettings";
import "../settings/settings.css";

interface Props { edits: ReportEdits; clientId: string; clientName: string; extensionId: string; months: string[]; stamp: string; version: number }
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
  /** Whether a device has offered to write. Undefined until it is known. */
  devices: boolean | undefined;
  names: ReadonlyMap<number, string>;
  screen: ReportScreen;
  show(change: Partial<ReportScreen>): void;
}

function DraftHistory({ edits, extensionId, url, stamp, version, client, period, devices, names, screen, show }: HistoryProps) {
  const { opened, wanted } = screen;
  const setOpened = useCallback((opened: string | null) => show({ opened }), [show]);
  const [jobs, setJobs] = useState<ReportJob[] | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  const [revision, setRevision] = useState(0);
  const requestKey = JSON.stringify([stamp, version, url]);
  const [pending, setPending] = useState(() => remembered(requestKey));
  // A requested version opens as soon as a read finds it completed, also after the page was reloaded.
  const awaitedKey = requestKey + "/awaited";
  const methodKey = requestKey + "/method";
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
          if (!controller.signal.aborted && [401, 403, 404, 409].includes(response.status)) edits.refuse(extensionId);
          throw new Error();
        }
        const data: { jobs: ReportJob[] } = await response.json();
        if (controller.signal.aborted) return;
        setJobs(data.jobs);
        const draft = edits.get(extensionId);
        if (draft) {
          if (draft.stamp === stamp && draft.version === version && draft.period === period &&
              data.jobs.some(job => job.id === draft.jobId && job.original?.version === draft.originalVersion)) setOpened(draft.jobId);
          else edits.refuse(extensionId);
        }
        const awaited = data.jobs.find(job => job.id === remembered(awaitedKey));
        if (awaited && !changing(awaited)) {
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
  }, [url, stamp, version, revision, period, extensionId, edits, awaitedKey, setOpened]);

  const invalidate = useCallback((status: number) => {
    if (status !== 503) edits.refuse(extensionId);
    setJobs(null);
    setOpened(null);
    setMessage(status === 409 ? "版または設定が変わりました。下書きの履歴を更新してください。"
      : "報告書を表示できません。設定と利用許可を確認して履歴を更新してください。");
  }, [edits, extensionId, setOpened]);

  const waiting = jobs?.some(changing) ?? false;
  useEffect(() => {
    if (!waiting || busy) return;
    const controller = new AbortController();
    // Devices can take minutes. Look again quietly, and leave an open text alone.
    const timer = setInterval(() => void quietly(controller.signal), 5000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [waiting, busy, url, stamp, version, awaitedKey, edits, extensionId, setOpened]);

  async function quietly(signal?: AbortSignal) {
    if (document.visibilityState !== "visible" || submission.current) return;
    try {
      const response = await fetch(url, { headers: { "Extension-View-Scope": stamp, "Extension-Setting-Version": String(version) },
        cache: "no-store", signal });
      if (response.status === 503) return;
      if (!response.ok) { setRevision(r => r + 1); return; }
      const data: { jobs: ReportJob[] } = await response.json();
      if (signal?.aborted || submission.current) return;
      setJobs(data.jobs);
      const awaited = data.jobs.find(job => job.id === remembered(awaitedKey));
      if (awaited && !changing(awaited)) {
        remember(awaitedKey, null);
        if (awaited.original && !edits.has(extensionId)) setOpened(awaited.id);
      }
    } catch { /* The next look or the owner's refresh tells. */ }
  }

  async function act(job: string, action: "cancel" | "bullets") {
    if (submission.current || busy) return;
    const controller = new AbortController();
    submission.current = controller;
    setBusy(true);
    try {
      const response = await fetch(`${url}/${job}/generation`, { method: "POST", headers: { "Content-Type": "application/json",
        "Extension-View-Scope": stamp, "Extension-Setting-Version": String(version) }, body: JSON.stringify({ action }), signal: controller.signal });
      // A job that has just finished refuses the change. The new list shows it.
      if (response.ok && action === "bullets") remember(awaitedKey, job);
    } catch { /* The list shows what became of it. */ }
    submission.current = null;
    if (!controller.signal.aborted) setRevision(r => r + 1);
  }

  async function create(chosen: ReportMethod) {
    if (submission.current || busy || (!pending && !jobs)) return;
    const id = pending ?? crypto.randomUUID();
    const method: ReportMethod = !pending ? chosen : remembered(methodKey) === "ai" ? "ai" : "bullets";
    const controller = new AbortController();
    submission.current = controller;
    setOpened(null);
    setBusy(true);
    try {
      remember(requestKey, id);
      remember(methodKey, method === "ai" ? method : null);
      setPending(id);
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json",
        "Extension-View-Scope": stamp }, body: JSON.stringify({ id, settingVersion: version, method }),
        signal: controller.signal });
      if (response.status !== 202) throw new Error();
      if (!controller.signal.aborted) {
        remember(requestKey, null);
        remember(methodKey, null);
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
  // The owner may have asked for it while another instance was on screen, so it is left for the one that is ready.
  const want = (method: ReportMethod) => edits.giveUp(extensionId, () => show({ opened: null, wanted: { key: requestKey, method } }));
  const ready = !busy && !!(pending || jobs);
  useEffect(() => {
    if (!wanted || (wanted.key === requestKey && !ready)) return;
    show({ wanted: null });
    if (wanted.key === requestKey) void create(wanted.method);
  }, [wanted, ready, requestKey]);

  return <SpaceBetween size="s">
    <SpaceBetween direction="horizontal" size="xs">
      <Button disabled={busy || (!pending && (!jobs || devices === undefined))} onClick={() => want(devices ? "ai" : "bullets")}>
        {pending ? "同じ依頼を再試行" : jobs?.length ? "新しい版を作成" : "下書きを作成"}
      </Button>
      {devices && !pending && <Button disabled={busy || !jobs} onClick={() => want("bullets")}>箇条書きで作成</Button>}
      <Button iconName="refresh" disabled={busy} onClick={() => setRevision(r => r + 1)}>下書きの履歴を更新</Button>
    </SpaceBetween>
    {pending && jobs?.some(job => job.id === pending) && <p role="status">前回の依頼は受付済みです。同じ依頼を再試行しても版は増えません。</p>}
    {(devices === undefined || (busy && !jobs)) && <Loading>下書きの履歴を読み込み中</Loading>}
    {message && <Alert type="error">{message}</Alert>}
    {!!jobs?.length && <ul className="report-jobs" ref={list}>{jobs.slice(0, shown).map(job => <li key={job.id}>
      <div className="report-job">
        <StatusIndicator type={jobLabel(job, names).type}>{jobLabel(job, names).text}</StatusIndicator>
        {job.original && <>
          <Box color="text-body-secondary">版 {job.original.version}（採用 {job.original.included} 件、除外 {job.original.excluded} 件）</Box>
          <Button ariaExpanded={opened === job.id} disabled={busy}
            onClick={() => edits.giveUp(extensionId, () => setOpened(opened === job.id ? null : job.id))}>
            {opened === job.id ? "本文の確認を閉じる" : `原本 ${job.original.version} を確認・編集`}
          </Button>
        </>}
      </div>
      <GenerationDetails job={job} url={url} headers={{ "Extension-View-Scope": stamp, "Extension-Setting-Version": String(version) }}
        busy={busy || !!pending} act={action => void act(job.id, action)} again={() => want("ai")} look={() => void quietly()} />
      {job.moved && <Alert type="warning">作成後に割り当てが変わりました。内容を確認して作り直してください。</Alert>}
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
  const [initial] = useState((): ReportScreen => {
    const saved = remembered(selectionKey);
    const period = saved && /^\d{4}-\d{2}(-\d{2})?$/.test(saved) && months.includes(saved.slice(0, 7)) ? saved : months[0];
    const month = period.slice(0, 7);
    return { month, daily: period.length === 10, date: period.length === 10 ? period : month + "-01", opened: null, wanted: null };
  });
  const kept = edits.screen(selectionKey);
  const screen = kept && months.includes(kept.month) ? kept : initial;
  const { month, daily, date } = screen;
  const show = useCallback((change: Partial<ReportScreen>) => {
    const now = edits.screen(selectionKey);
    edits.show(selectionKey, { ...(now && months.includes(now.month) ? now : initial), ...change });
  }, [edits, selectionKey, initial, months]);
  const settings = useReportSettings(clientId, extensionId);
  const devices = settings.settings ? settings.settings.devices.length > 0 : settings.failed ? false : undefined;
  function select(change: { month?: string; daily?: boolean; date?: string }) {
    const next = { month, daily, date, ...change };
    edits.giveUp(extensionId, () => {
      show({ ...next, opened: null, wanted: null });
      if (!next.daily || (next.date.length === 10 && next.date.slice(0, 7) === next.month)) remember(selectionKey, next.daily ? next.date : next.month);
    });
  }
  const period = daily ? date : month;
  const url = ["/v1/reports", clientId, extensionId, period].map((part, i) => i ? encodeURIComponent(part) : part).join("/");
  return <SpaceBetween size="m">
    <SpaceBetween direction="horizontal" size="s">
      <FormField label="報告の種類" controlId={id + "-kind"}>
        <Select controlId={id + "-kind"} selectedOption={kinds[daily ? 1 : 0]} options={kinds}
          onChange={({ detail }) => select({ daily: detail.selectedOption.value === "day" })} />
      </FormField>
      <FormField label="報告の対象月" controlId={id + "-month"}>
        <Select controlId={id + "-month"} selectedOption={{ value: month, label: month }}
          options={months.map(value => ({ value, label: value }))}
          onChange={({ detail }) => select({ month: detail.selectedOption.value!, date: detail.selectedOption.value + "-01" })} />
      </FormField>
      {daily && <FormField label="報告の対象日" controlId={id + "-day"}>
        <DatePicker controlId={id + "-day"} value={date} format="iso" inputFormat="iso"
          onChange={({ detail }) => select({ date: detail.value })} />
      </FormField>}
    </SpaceBetween>
    {/* The list of drafts changes while devices write. It comes last, so it moves nothing. */}
    <ReportAutomation state={settings} clientName={clientName} />
    {period.slice(0, 7) === month && (!daily || /^\d{4}-\d{2}-\d{2}$/.test(period)) ? <DraftHistory edits={edits} extensionId={extensionId} key={url} url={url} stamp={stamp} version={version} client={clientName} period={period} devices={devices} names={settings.names} screen={screen} show={show} />
      : <p role="status">対象月の日付を選んでください。</p>}
  </SpaceBetween>;
}
