import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button, { type ButtonProps } from "@cloudscape-design/components/button";
import Cards from "@cloudscape-design/components/cards";
import Container from "@cloudscape-design/components/container";
import ContentLayout from "@cloudscape-design/components/content-layout";
import DatePicker from "@cloudscape-design/components/date-picker";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import KeyValuePairs from "@cloudscape-design/components/key-value-pairs";
import Modal from "@cloudscape-design/components/modal";
import Select from "@cloudscape-design/components/select";
import SpaceBetween from "@cloudscape-design/components/space-between";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import type { ProjectChange, ProjectDirectory as Directory } from "@project-management/core-server/projects";
import { sameScope } from "@project-management/core-server/projects/history";
import { noteSession, useUnsaved } from "../shell/context";
import { ConnectionsLink, EmptyState, Loading, Notice, SignedOut } from "../src/states";
import { BulkConfirmation, type BulkKind } from "./BulkConfirmation";
import { clientName, isDate, joined, projectNames, unconfirmed } from "./names";
import "./projects.css";

type Project = Directory["projects"][number];
const endpoint = "/v1/projects";

function onDate(project: Project, date: string) {
  return project.periods.find(p => p.from <= date && (p.untilExclusive === null || date < p.untilExclusive));
}

function ProjectEditor({ data, project, draft, checking, readError, retry, viewTag, canSave, close, saved, stale, signedOut }: {
  checking: boolean; readError: string; retry(): void; viewTag: string | null; canSave(): boolean; signedOut(): void;
  data: Directory; project: Project; draft?: ProjectChange; close(): void; saved(): void; stale(change: ProjectChange): void;
}) {
  const [initial] = useState(() => ({ from: draft?.from ?? data.localDate, target: draft ? draft.clientId ?? "" :
    data.clients.find(client => client.id === project.observedClientId)?.id ?? "" }));
  const [from, setFrom] = useState(initial.from);
  const [target, setTarget] = useState(initial.target);
  useUnsaved(from !== initial.from || target !== initial.target);
  const [reviewing, setReviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const cancel = useRef<ButtonProps.Ref>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { (reviewing ? cancel.current : input.current)?.focus(); }, [reviewing]);
  const before = onDate(project, from)?.clientId ?? null;
  const next = project.periods.find(period => period.from > from);
  const clientId = target || null;
  const missingClient = clientId !== null && !data.clients.some(c => c.id === clientId);
  const valid = isDate(from) && before !== clientId && !missingClient;

  const options = [{ value: "", label: "所属を終了" },
    ...(missingClient ? [{ value: target, label: `${target}（一覧にありません）`, disabled: true }] : []),
    ...data.clients.map(c => ({ value: c.id, label: clientName(data, c.id) }))];

  async function confirm() {
    if (!reviewing || !valid || inFlight.current || !canSave()) return;
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      const change: ProjectChange = { scope: data.scope, projectId: project.id, from, clientId, version: project.version };
      const response = await fetch(endpoint, { method: "PUT", headers: { "Content-Type": "application/json",
        ...(viewTag ? { "Project-View-Scope": viewTag } : {}) },
        body: JSON.stringify(change) });
      if (!mounted.current) return;
      if (response.status === 401) { signedOut(); return; }
      if (response.status === 409) { stale(change); return; }
      if (response.status !== 204) throw new Error();
      saved();
    } catch {
      setError("保存結果を確認できません。一覧を再読み込みして履歴を確認してください。");
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return <Modal visible onDismiss={() => { if (!inFlight.current) close(); }} closeAriaLabel="閉じる"
    header={reviewing ? "所属変更の確認" : "案件の所属を編集"}>
    <div hidden={checking || Boolean(readError)}><SpaceBetween size="m">
      <strong>{projectNames(data).get(project.id)}</strong>
      {reviewing ? <>
        <div>適用期間　{from} から {next ? `${next.from} の前日まで` : "終了日なし"}</div>
        <div>変更前　{clientName(data, before)}</div>
        <div>変更後　{clientId === null ? "所属を終了" : clientName(data, clientId)}</div>
      </> : <>
        <FormField label={`適用日（${data.timeZone}）`} controlId="projects-from">
          <DatePicker controlId="projects-from" value={from} ref={input} format="iso" inputFormat="iso"
            onChange={({ detail }) => setFrom(detail.value)} />
        </FormField>
        <FormField label="変更後のクライアント" controlId="projects-client"
          constraintText={missingClient ? "取込後の一覧から変更先を選び直してください。" : undefined}>
          <Select controlId="projects-client" options={options} filteringType={options.length > 10 ? "auto" : "none"}
            filteringAriaLabel="取引先を検索" selectedOption={options.find(option => option.value === target)!}
            onChange={({ detail }) => setTarget(detail.selectedOption.value!)} />
        </FormField>
        {isDate(from) && <div>適用日の所属　{clientName(data, before)}</div>}
      </>}
      {error && <Alert type="error">{error}</Alert>}
      <div className="project-actions">
        <Button variant="link" ref={cancel} disabled={saving} onClick={close}>取消</Button>
        {reviewing && <Button disabled={saving} onClick={() => setReviewing(false)}>編集に戻る</Button>}
        <Button variant="primary" disabled={!valid || saving} loading={saving}
          onClick={() => reviewing ? void confirm() : setReviewing(true)}>{reviewing ? "確定して保存" : "変更を確認"}</Button>
      </div>
    </SpaceBetween></div>
    {checking && <Loading>案件を再確認中</Loading>}
    {readError && <Alert type="warning" action={<Button onClick={retry}>再試行</Button>}>{readError}</Alert>}
  </Modal>;
}

export function ProjectDirectory() {
  const [data, setData] = useState<Directory | null>(null);
  const request = useRef<AbortController | null>(null);
  const identity = useRef<{ scope: Directory["scope"]; tag: string | null } | null>(null);
  const verified = useRef(false);
  const foregroundFocus = useRef<HTMLElement | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<"guest" | "unconnected" | null>(null);
  const [editing, setEditing] = useState<Project | null>(null);
  const [bulk, setBulk] = useState<BulkKind | null>(null);
  const bulkOpen = useRef(false);
  bulkOpen.current = bulk !== null;
  const [loading, setLoading] = useState(true);
  const [drafts, setDrafts] = useState<ProjectChange[]>([]);
  useUnsaved(drafts.length > 0);
  const actions = useRef(new Map<string, ButtonProps.Ref>());
  const reloadButton = useRef<ButtonProps.Ref>(null);
  type Origin = Pick<ProjectChange, "scope" | "projectId">;
  const returnFocus = useRef<Origin | "reload" | null>(null);
  /** The project named by the address, until the first list is shown. */
  const asked = useRef(new URLSearchParams(location.search).get("project"));
  const reveal = useRef(false);
  const askedEarlier = useRef(new URLSearchParams(location.search).get("bulk") === "earlier");

  useLayoutEffect(() => {
    const origin = returnFocus.current;
    if (loading) return;
    if (error) {
      if (origin && !editing && !bulk) reloadButton.current?.focus();
      return;
    }
    const focused = foregroundFocus.current;
    foregroundFocus.current = null;
    if (!origin) {
      if (focused?.isConnected) focused.focus();
      return;
    }
    const action = origin !== "reload" && data && sameScope(data.scope, origin.scope)
      ? actions.current.get(origin.projectId) : undefined;
    (action ?? reloadButton.current)?.focus();
    if (action && reveal.current) {
      const button = document.activeElement;
      // The cards take their final height one frame after they are shown.
      requestAnimationFrame(() => requestAnimationFrame(() => button?.scrollIntoView({ block: "center" })));
    }
    reveal.current = false;
    // On a failed read the retry button is operable. Retain the origin for its next successful read.
    if (data) returnFocus.current = null;
  }, [loading, data, error, editing, bulk]);

  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    verified.current = false;
    setLoading(true);
    setError("");
    setProblem(null);
    function forget() {
      identity.current = null;
      foregroundFocus.current = null;
      returnFocus.current = null;
      setEditing(null);
      setBulk(null);
      setDrafts([]);
      setMessage(bulkOpen.current ? "接続または組織が変わったため、まとめての変更を中止しました。現在の所属を確認してください。" : "");
    }
    try {
      const read = () => fetch(endpoint, { signal: controller.signal, cache: "no-store" });
      let response = await read();
      if (response.status === 409 && !controller.signal.aborted) response = await read();
      if (controller.signal.aborted) return;
      noteSession(response.status);
      if (response.status === 401) {
        forget();
        returnFocus.current = "reload";
        setData(null);
        setProblem("guest");
        return;
      }
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) {
        if (result.code === "unconnected") {
          forget();
          returnFocus.current = "reload";
          setData(null);
          setProblem("unconnected");
        } else setError("案件の所属履歴を取得できません。");
        return;
      }
      const directory: Directory = result;
      const tag = response.headers.get("Project-View-Scope");
      const previous = identity.current;
      if (previous && (previous.tag !== tag || !sameScope(previous.scope, directory.scope))) {
        forget();
        returnFocus.current = "reload";
      } else {
        setEditing(project => project && directory.projects.some(p => p.id === project.id) ? project : null);
        setDrafts(items => items.filter(draft => sameScope(directory.scope, draft.scope) &&
          directory.projects.some(project => project.id === draft.projectId)));
      }
      if (askedEarlier.current) {
        // A notice about unattributed time leads here. Opening it once is enough.
        askedEarlier.current = false;
        const url = new URL(location.href);
        url.searchParams.delete("bulk");
        history.replaceState(history.state, "", url);
        if (directory.projects.some(project => project.periods.length)) setBulk("earlier");
      }
      if (asked.current !== null) {
        const projectId = asked.current;
        asked.current = null;
        reveal.current = directory.projects.some(project => project.id === projectId);
        if (reveal.current) returnFocus.current = { scope: directory.scope, projectId };
        else setMessage("選んだ案件は一覧にありません。");
      }
      identity.current = { scope: directory.scope, tag };
      verified.current = true;
      setData(directory);
    } catch {
      if (!controller.signal.aborted) {
        setError("案件の所属履歴を取得できません。");
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    function foreground() {
      if (document.visibilityState !== "visible") return;
      if (verified.current && document.activeElement instanceof HTMLElement) {
        foregroundFocus.current = document.activeElement;
      }
      void load();
    }
    function suspend() {
      if (verified.current && document.activeElement instanceof HTMLElement) foregroundFocus.current = document.activeElement;
      verified.current = false;
      request.current?.abort();
      setLoading(true);
    }
    function visibility() { if (document.visibilityState === "visible") foreground(); else suspend(); }
    function restored(event: PageTransitionEvent) { if (event.persisted) foreground(); }
    const changes = new BroadcastChannel("owner-connection");
    changes.onmessage = () => void load();
    window.addEventListener("focus", foreground);
    window.addEventListener("pageshow", restored);
    window.addEventListener("pagehide", suspend);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      changes.close();
      request.current?.abort();
      window.removeEventListener("focus", foreground);
      window.removeEventListener("pageshow", restored);
      window.removeEventListener("pagehide", suspend);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [load]);

  function refresh(note: string, origin?: Origin) {
    returnFocus.current = origin ?? returnFocus.current ?? "reload";
    setEditing(null);
    setBulk(null);
    setData(null);
    setMessage(note);
    setLoading(true);
    void load();
  }

  const viewTag = identity.current?.tag ?? null;
  const sameView = () => Boolean(data && identity.current && identity.current.tag === viewTag && sameScope(data.scope, identity.current.scope));
  const names = data ? projectNames(data) : new Map<string, string>();
  const waiting = data ? unconfirmed(data).length : 0;
  const hidden = loading || Boolean(error);
  return <><ContentLayout header={<Header variant="h1" description="時間を取引先別に集計するため、案件ごとの取引先と期間を確定します。"
    actions={<Button iconName="refresh" ref={reloadButton} disabled={loading} onClick={() => refresh("")}>再読み込み</Button>}>案件の所属</Header>}>
    <div className="project-directory">
    <Notice>{!loading && !error && message && <Alert type="info">{message}</Alert>}</Notice>
    {error && !editing && !bulk && <Alert type="error" action={<ConnectionsLink>接続を確認</ConnectionsLink>}>{error}</Alert>}
    {loading && <Container><Loading>案件を読み込み中</Loading></Container>}
    {problem === "guest" && <Container><SignedOut>案件を表示するには、本人確認のためログインしてください。</SignedOut></Container>}
    {problem === "unconnected" && <Container><EmptyState title="案件の読み取り元が未接続です。" action={<ConnectionsLink />}>
      「接続」で時間記録の組織を選ぶと、案件を取り込みます。
    </EmptyState></Container>}
    {data && <div className="project-list" hidden={hidden}>
      <Cards items={data.projects} trackBy="id" cardsPerRow={[{ cards: 1 }, { minWidth: 760, cards: 2 }]}
        ariaLabels={{ cardsLabel: "案件", itemSelectionLabel: () => "", selectionGroupLabel: "" }}
        // The warning comes and goes. Below the heading it pushes nothing that the owner looks for.
        header={<SpaceBetween size="s"><Header variant="h2" counter={`（${data.projects.length}）`} description={`${data.localDate}（${data.timeZone}）の所属`}
          actions={data.projects.some(project => project.periods.length) &&
            <Button onClick={() => { setMessage(""); setBulk("earlier"); }}>適用日をまとめて早める</Button>}>案件</Header>
          {waiting > 0 && <Alert type="warning" header={`所属が未確定の案件が ${waiting} 件あります`}
            action={<Button onClick={() => { setMessage(""); setBulk("confirm"); }}>まとめて確定</Button>}>
            確定するまで、これらの案件の時間は取引先別の集計に入りません。
          </Alert>}</SpaceBetween>}
        empty={<EmptyState title="取り込んだ案件はありません。">時間記録サービスに案件を登録してから、再読み込みしてください。</EmptyState>}
        cardDefinition={{
          header: project => <SpaceBetween direction="horizontal" size="xs">
            <span>{names.get(project.id)}</span>{project.archived && <StatusIndicator type="stopped">終了済み</StatusIndicator>}
          </SpaceBetween>,
          sections: [
            { id: "clients", content: project => <KeyValuePairs columns={2} items={[
              { label: "確認済みの取引先", value: project.periods.length
                ? clientName(data, onDate(project, data.localDate)?.clientId ?? null) : <StatusIndicator type="warning">未確定</StatusIndicator> },
              { label: "取込時の取引先", value: project.observedClientId === null ? "取引先なし" : clientName(data, project.observedClientId) },
            ]} /> },
            { id: "history", header: "所属履歴", content: project => project.periods.length > 0
              ? <ul aria-label="所属履歴">{joined(project.periods).map(period =>
                <li key={period.from}>{period.from} から {period.untilExclusive ? `${period.untilExclusive} の前日まで` : "終了日なし"}　{clientName(data, period.clientId)}</li>
              )}</ul> : "確定した所属はありません" },
            { id: "actions", content: project => {
              const draft = drafts.find(change => change.projectId === project.id);
              const action = draft ? "下書きを再編集" : "所属を編集";
              return <SpaceBetween size="s">
                {draft && <Alert type="warning" header="所属履歴が更新されました">
                  下書きの適用日　{draft.from}<br />
                  下書きの変更先　{draft.clientId === null ? "所属を終了" : clientName(data, draft.clientId)}<br />
                  最新の所属履歴を確認して、下書きを再編集するか破棄してください。
                </Alert>}
                <SpaceBetween direction="horizontal" size="xs">
                  <Button ref={button => {
                    if (button) actions.current.set(project.id, button);
                    else actions.current.delete(project.id);
                  }} ariaLabel={`${names.get(project.id)}の${action}`}
                    onClick={() => { setEditing(project); setMessage(""); }}>{action}</Button>
                  {draft && <Button onClick={() => {
                    setDrafts(previous => previous.filter(change => change.projectId !== project.id));
                    actions.current.get(project.id)?.focus();
                  }}>下書きを破棄</Button>}
                </SpaceBetween>
              </SpaceBetween>;
            } },
          ],
        }} />
    </div>}
    </div></ContentLayout>
    {bulk && data && <BulkConfirmation key={bulk} kind={bulk} directory={data} viewTag={viewTag} checking={loading} readError={error} retry={() => void load()}
      close={() => setBulk(null)} finished={refresh} />}
    {editing && data && <ProjectEditor data={data} project={editing} checking={loading}
      readError={error} retry={() => void load()} viewTag={viewTag} canSave={() => verified.current && sameView()} signedOut={() => refresh("")}
      draft={drafts.find(change => change.projectId === editing.id)} close={() => setEditing(null)}
      saved={() => {
        if (!sameView()) return;
        setDrafts(previous => previous.filter(change => change.projectId !== editing.id));
        refresh("所属変更を保存しました。", { scope: data.scope, projectId: editing.id });
      }} stale={change => {
        if (!sameView()) return;
        setDrafts(previous => [...previous.filter(draft => draft.projectId !== change.projectId), change]);
        refresh("読み込み時点から所属または接続が変わりました。履歴を確認してください。", change);
      }} />}
  </>;
}
