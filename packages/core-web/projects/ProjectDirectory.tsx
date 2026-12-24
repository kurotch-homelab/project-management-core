import { useEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import Modal from "@cloudscape-design/components/modal";
import SpaceBetween from "@cloudscape-design/components/space-between";
import type { ProjectChange, ProjectDirectory as Directory } from "../../core-server/projects/index";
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

function ProjectEditor({ data, project, close, saved, stale }: {
  data: Directory; project: Project; close(): void; saved(): void; stale(): void;
}) {
  const [from, setFrom] = useState(data.localDate);
  const [target, setTarget] = useState(data.clients.find(client => client.id === project.observedClientId)?.id ?? "");
  const [reviewing, setReviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { (reviewing ? cancel.current : input.current)?.focus(); }, [reviewing]);
  const before = onDate(project, from)?.clientId ?? null;
  const next = project.periods.find(period => period.from > from);
  const clientId = target || null;
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(from) && before !== clientId &&
    (clientId === null || data.clients.some(c => c.id === clientId));

  async function confirm() {
    if (!reviewing || !valid || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      const change: ProjectChange = { scope: data.scope, projectId: project.id, from, clientId, version: project.version };
      const response = await fetch(endpoint, { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change) });
      if (response.status === 409) { stale(); return; }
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
    <SpaceBetween size="m">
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
        <FormField label="変更後のクライアント" controlId="projects-client">
          <select id="projects-client" className="project-input" value={target} onChange={e => setTarget(e.target.value)}>
            <option value="">所属を終了</option>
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
    </SpaceBetween>
  </Modal>;
}

export function ProjectDirectory() {
  const [data, setData] = useState<Directory | null>(null);
  const [revision, reload] = useState(0);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [editing, setEditing] = useState<Project | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setError("");
      try {
        const response = await fetch(endpoint, { signal: controller.signal, cache: "no-store" });
        const result = await response.json();
        if (!response.ok) {
          setData(null);
          setError(result.code === "unconnected" ? "案件の読み取り元が未接続です。" : "案件の所属履歴を取得できません。");
        } else setData(result);
      } catch {
        if (!controller.signal.aborted) { setData(null); setError("案件の所属履歴を取得できません。"); }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [revision]);

  function refresh(note: string) {
    setEditing(null);
    setMessage(note);
    setLoading(true);
    reload(n => n + 1);
  }

  return <section className="project-directory">
    <Header variant="h1" actions={<Button disabled={loading} onClick={() => refresh("")}>再読み込み</Button>}>案件の所属</Header>
    {message && <p role="status">{message}</p>}
    {error && <Alert type="warning">{error}</Alert>}
    {loading && <p role="status">案件を読み込み中</p>}
    {data && <>
      <p>{data.localDate}（{data.timeZone}）の所属</p>
      {!data.projects.length && <p>取り込んだ案件はありません。</p>}
      {data.projects.map(project => <Container key={project.id} header={<Header variant="h2">{project.name}（{project.id}）</Header>}>
        <SpaceBetween size="s">
          {project.archived && <span>終了済み案件</span>}
          <div>確認済み　{clientName(data, onDate(project, data.localDate)?.clientId ?? null)}</div>
          <div>取込時の所属　{project.observedClientId === null ? "取引先なし" : clientName(data, project.observedClientId)}</div>
          {project.periods.length > 0 && <ul aria-label="所属履歴">{project.periods.map(period =>
            <li key={period.from}>{period.from} から {period.untilExclusive ? `${period.untilExclusive} の前日まで` : "終了日なし"}　{clientName(data, period.clientId)}</li>
          )}</ul>}
          <Button disabled={loading} ariaLabel={`${project.name}（${project.id}）の所属を編集`}
            onClick={() => { setEditing(project); setMessage(""); }}>所属を編集</Button>
        </SpaceBetween>
      </Container>)}
    </>}
    {editing && data && <ProjectEditor data={data} project={editing} close={() => setEditing(null)}
      saved={() => refresh("所属変更を保存しました。")} stale={() => refresh("読み込み時点から所属または接続が変わりました。履歴を確認してください。")} />}
  </section>;
}
