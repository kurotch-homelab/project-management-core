import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button, { type ButtonProps } from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import Modal from "@cloudscape-design/components/modal";
import SpaceBetween from "@cloudscape-design/components/space-between";
import type { ProjectChange, ProjectDirectory as Directory } from "@project-management/core-server/projects";
import { sameScope } from "@project-management/core-server/projects/history";
import "./projects.css";

type Project = Directory["projects"][number];
const endpoint = "/v1/projects";

function clientName(data: Directory, id: string | null) {
  if (id === null) return "所属履歴不明";
  const name = data.clients.find(client => client.id === id)?.name;
  return name ? `${name}（${id}）` : id;
}

function onDate(project: Project, date: string) {
  return project.periods.find(p => p.from <= date && (p.untilExclusive === null || date < p.untilExclusive));
}

function ProjectEditor({ data, project, draft, checking, readError, retry, viewTag, canSave, close, saved, stale, signedOut }: {
  checking: boolean; readError: string; retry(): void; viewTag: string | null; canSave(): boolean; signedOut(): void;
  data: Directory; project: Project; draft?: ProjectChange; close(): void; saved(): void; stale(change: ProjectChange): void;
}) {
  const [from, setFrom] = useState(draft?.from ?? data.localDate);
  const [target, setTarget] = useState(draft ? draft.clientId ?? "" :
    data.clients.find(client => client.id === project.observedClientId)?.id ?? "");
  const [reviewing, setReviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const cancel = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { (reviewing ? cancel.current : input.current)?.focus(); }, [reviewing]);
  const before = onDate(project, from)?.clientId ?? null;
  const next = project.periods.find(period => period.from > from);
  const clientId = target || null;
  const missingClient = clientId !== null && !data.clients.some(c => c.id === clientId);
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(from) && before !== clientId && !missingClient;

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
      <strong>{project.name}（{project.id}）</strong>
      {reviewing ? <>
        <div>適用期間　{from} から {next ? `${next.from} の前日まで` : "終了日なし"}</div>
        <div>変更前　{clientName(data, before)}</div>
        <div>変更後　{clientId === null ? "所属を終了" : clientName(data, clientId)}</div>
      </> : <>
        <FormField label={`適用日（${data.timeZone}）`} controlId="projects-from">
          <input id="projects-from" className="project-input" type="date" value={from} ref={input}
            onChange={e => setFrom(e.target.value)} />
        </FormField>
        <FormField label="変更後のクライアント" controlId="projects-client"
          constraintText={missingClient ? "取込後の一覧から変更先を選び直してください。" : undefined}>
          <select id="projects-client" className="project-input" value={target} onChange={e => setTarget(e.target.value)}>
            <option value="">所属を終了</option>
            {missingClient && <option value={target} disabled>{target}（一覧にありません）</option>}
            {data.clients.map(c => <option key={c.id} value={c.id}>{clientName(data, c.id)}</option>)}
          </select>
        </FormField>
        {from && <div>適用日の所属　{clientName(data, before)}</div>}
      </>}
      {error && <Alert type="error">{error}</Alert>}
      <div className="project-actions">
        <button type="button" ref={cancel} disabled={saving} onClick={close}>取消</button>
        {reviewing && <Button disabled={saving} onClick={() => setReviewing(false)}>編集に戻る</Button>}
        <Button variant="primary" disabled={!valid || saving} loading={saving}
          onClick={() => reviewing ? void confirm() : setReviewing(true)}>{reviewing ? "確定して保存" : "変更を確認"}</Button>
      </div>
    </SpaceBetween></div>
    {checking && <p role="status">案件を再確認中</p>}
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
  const [editing, setEditing] = useState<Project | null>(null);
  const [loading, setLoading] = useState(true);
  const [drafts, setDrafts] = useState<ProjectChange[]>([]);
  const actions = useRef(new Map<string, ButtonProps.Ref>());
  const reloadButton = useRef<ButtonProps.Ref>(null);
  type Origin = Pick<ProjectChange, "scope" | "projectId">;
  const returnFocus = useRef<Origin | "reload" | null>(null);

  useLayoutEffect(() => {
    const origin = returnFocus.current;
    if (loading) return;
    if (error) {
      if (origin && !editing) reloadButton.current?.focus();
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
    // On a failed read the retry button is operable. Retain the origin for its next successful read.
    if (data) returnFocus.current = null;
  }, [loading, data, error, editing]);

  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    verified.current = false;
    setLoading(true);
    setError("");
    function forget() {
      identity.current = null;
      foregroundFocus.current = null;
      returnFocus.current = null;
      setEditing(null);
      setDrafts([]);
      setMessage("");
    }
    try {
      const read = () => fetch(endpoint, { signal: controller.signal, cache: "no-store" });
      let response = await read();
      if (response.status === 409 && !controller.signal.aborted) response = await read();
      if (controller.signal.aborted) return;
      if (response.status === 401) {
        forget();
        returnFocus.current = "reload";
        setData(null);
        setError("案件を表示するには接続設定でログインしてください。");
        return;
      }
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) {
        if (result.code === "unconnected") {
          forget();
          returnFocus.current = "reload";
          setData(null);
        }
        setError(result.code === "unconnected" ? "案件の読み取り元が未接続です。" : "案件の所属履歴を取得できません。");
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
    window.addEventListener("focus", foreground);
    window.addEventListener("pageshow", restored);
    window.addEventListener("pagehide", suspend);
    document.addEventListener("visibilitychange", visibility);
    return () => {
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
    setData(null);
    setMessage(note);
    setLoading(true);
    void load();
  }

  const viewTag = identity.current?.tag ?? null;
  const sameView = () => Boolean(data && identity.current && identity.current.tag === viewTag && sameScope(data.scope, identity.current.scope));
  return <section className="project-directory">
    <Header variant="h1" actions={<Button ref={reloadButton} disabled={loading} onClick={() => refresh("")}>再読み込み</Button>}>案件の所属</Header>
    {!loading && !error && message && <p role="status">{message}</p>}
    {error && !editing && <Alert type="warning">{error}</Alert>}
    {loading && <p role="status">案件を読み込み中</p>}
    {data && <div className="project-list" hidden={loading || Boolean(error)}>
      <p>{data.localDate}（{data.timeZone}）の所属</p>
      {!data.projects.length && <p>取り込んだ案件はありません。</p>}
      {data.projects.map(project => {
        const draft = drafts.find(change => change.projectId === project.id);
        const action = draft ? "下書きを再編集" : "所属を編集";
        return <Container key={project.id} header={<Header variant="h2">{project.name}（{project.id}）</Header>}>
          <SpaceBetween size="s">
            {project.archived && <span>終了済み案件</span>}
            <div>確認済み　{clientName(data, onDate(project, data.localDate)?.clientId ?? null)}</div>
            <div>取込時の所属　{project.observedClientId === null ? "取引先なし" : clientName(data, project.observedClientId)}</div>
            {project.periods.length > 0 && <ul aria-label="所属履歴">{project.periods.map(period =>
              <li key={period.from}>{period.from} から {period.untilExclusive ? `${period.untilExclusive} の前日まで` : "終了日なし"}　{clientName(data, period.clientId)}</li>
            )}</ul>}
            {draft && <Alert type="warning" header="所属履歴が更新されました">
              下書きの適用日　{draft.from}<br />
              下書きの変更先　{draft.clientId === null ? "所属を終了" : clientName(data, draft.clientId)}<br />
              最新の所属履歴を確認して、下書きを再編集するか破棄してください。
            </Alert>}
            <Button ref={button => {
              if (button) actions.current.set(project.id, button);
              else actions.current.delete(project.id);
            }} ariaLabel={`${project.name}（${project.id}）の${action}`}
              onClick={() => { setEditing(project); setMessage(""); }}>{action}</Button>
            {draft && <Button onClick={() => {
              setDrafts(previous => previous.filter(change => change.projectId !== project.id));
              actions.current.get(project.id)?.focus();
            }}>下書きを破棄</Button>}
          </SpaceBetween>
        </Container>;
      })}
    </div>}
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
  </section>;
}
