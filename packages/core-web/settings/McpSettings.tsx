import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import ContentLayout from "@cloudscape-design/components/content-layout";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import Input from "@cloudscape-design/components/input";
import Multiselect from "@cloudscape-design/components/multiselect";
import SpaceBetween from "@cloudscape-design/components/space-between";
import Table from "@cloudscape-design/components/table";
import Toggle from "@cloudscape-design/components/toggle";
import { noteSession, useUnsaved } from "../shell/context";
import { ConnectionsLink, EmptyState, Loading, SignedOut } from "../src/states";
import { McpPreview } from "./McpPreview";
import type { McpAllowedClient as AllowedClient, McpChange as Change, McpConnection as Connection } from "@project-management/core-server";

type Directory = { enabled: boolean; clients: { id: string; name: string }[]; connections: Connection[]; tag: string };
const endpoint = "/v1/mcp-settings";
const warning = "以降の取得を停止します。取得済みの情報は接続先に残る場合があります。";
const fields = "今日・今週・今月の請求実績、未登録候補の取得状況、基準時間、稼働率。取引先別の当月実績、契約の上下限、必要時間・残り時間、月末見込みと判定。対象範囲と集計時刻も渡ります。";
type Draft = { id?: string; name: string; clients: AllowedClient[] };

export function McpSettings() {
  const [view, setView] = useState<Directory | null>(null);
  const [preview, setPreview] = useState<Connection | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pending, setPending] = useState<Change | null>(null);
  const [token, setToken] = useState("");
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<"guest" | "failed" | null>(null);
  useUnsaved(draft !== null);
  const sequence = useRef(0);
  const request = useRef<AbortController | null>(null);
  const focusAfterSave = useRef(false);
  const confirmation = useRef<HTMLHeadingElement>(null);
  const clear = useCallback(() => {
    ++sequence.current;
    request.current?.abort();
    setView(null);
    setPreview(null);
    setDraft(null);
    setPending(null);
    setToken("");
    setMessage("");
    setProblem(null);
  }, []);
  const load = useCallback(async (note = "", issued?: { tag: string | null; token: string }) => {
    clear();
    const n = sequence.current;
    request.current = new AbortController();
    const signal = AbortSignal.any([request.current.signal, AbortSignal.timeout(30_000)]);
    try {
      const res = await fetch(endpoint, { cache: "no-store", signal });
      noteSession(res.status);
      if (res.status === 401) {
        if (n === sequence.current) setProblem("guest");
        return;
      }
      if (!res.ok) throw new Error();
      const data: Omit<Directory, "tag"> = await res.json();
      const tag = res.headers.get("ETag");
      if (!tag) throw new Error();
      if (n !== sequence.current) return;
      setView({ ...data, tag });
      setMessage(note);
      if (issued?.tag === tag) setToken(issued.token);
    } catch {
      if (n === sequence.current) setProblem("failed");
    }
  }, [clear]);
  useEffect(() => {
    void load();
    function refresh() { if (document.visibilityState === "visible") void load(); else clear(); }
    function restored(e: PageTransitionEvent) { if (e.persisted) refresh(); }
    const channel = new BroadcastChannel("owner-connection");
    channel.onmessage = refresh;
    window.addEventListener("focus", refresh);
    window.addEventListener("pagehide", clear);
    window.addEventListener("pageshow", restored);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      ++sequence.current;
      request.current?.abort();
      channel.close();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pagehide", clear);
      window.removeEventListener("pageshow", restored);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [clear, load]);
  useLayoutEffect(() => {
    if (pending) confirmation.current?.focus();
    else if (draft) document.getElementById("mcp-name")?.focus();
  }, [!!pending, !!draft]);
  useLayoutEffect(() => {
    if (!view || !focusAfterSave.current) return;
    focusAfterSave.current = false;
    (document.getElementById("mcp-token") ?? document.querySelector<HTMLElement>('[role="switch"]'))?.focus();
  }, [view, token]);

  async function save(input: Change) {
    if (!view) return;
    focusAfterSave.current = true;
    const tag = view.tag;
    clear();
    const n = sequence.current;
    request.current = new AbortController();
    const signal = AbortSignal.any([request.current.signal, AbortSignal.timeout(30_000)]);
    try {
      const res = await fetch(endpoint, { method: "PUT", headers: { "Content-Type": "application/json", "If-Match": tag },
        body: JSON.stringify(input), cache: "no-store", signal });
      if (!res.ok) throw new Error();
      const issued = res.status === 201 ? { tag: res.headers.get("ETag"), token: (await res.json()).token as string } : undefined;
      if (n === sequence.current) await load("保存しました。", issued);
    } catch {
      if (n === sequence.current) await load("変更を確認できません。最新の設定を確認してください。");
    }
  }
  const valid = draft && draft.name.trim() && draft.clients.length > 0 && draft.clients.every(c => c.alias.trim());
  const name = (id: string) => view?.clients.find(c => c.id === id)?.name ?? "現在選択できない取引先";
  const stop = pending && ("revoke" in pending || ("enabled" in pending && !pending.enabled));
  return <ContentLayout header={<Header variant="h1" description="許可したアプリから、別名で集計を読み取れるようにします。">MCP連携</Header>}>
    <Container><SpaceBetween size="m">
      {!view && !problem && <Loading>設定を確認中</Loading>}
      {problem === "guest" && <SignedOut>MCP連携を設定するには、本人確認のためログインしてください。</SignedOut>}
      {problem === "failed" && <Alert type="error" action={<SpaceBetween direction="horizontal" size="xs">
        <ConnectionsLink>接続を確認</ConnectionsLink><Button onClick={() => void load()}>再試行</Button>
      </SpaceBetween>}>MCP設定を取得できません。「接続」で組織の選択を確認してください。</Alert>}
      {view && message && <div role="status">{message}</div>}
      {view && <>
        <Toggle checked={view.enabled} disabled={!!pending} onChange={({ detail }) => {
          setToken(""); setDraft(null);
          if (detail.checked) void save({ enabled: true }); else setPending({ enabled: false });
        }}>MCP連携 {view.enabled ? "有効" : "無効"}</Toggle>
        {view.enabled && <>
          <Table items={view.connections} trackBy="id" variant="embedded" wrapLines
            empty={<EmptyState title="許可した接続はありません。" />} columnDefinitions={[
              { id: "app", header: "アプリ名", cell: row => row.name },
              { id: "clients", header: "取引先と別名", cell: row => row.clients.map(c => name(c.clientId) + " → " + c.alias).join("、") },
              { id: "manage", header: "操作", cell: row => <SpaceBetween direction="horizontal" size="xs">
                <Button disabled={!!pending || !row.clients.every(c => view.clients.some(v => v.id === c.clientId))}
                  onClick={() => { setToken(""); setDraft(null); setPreview(row); }}>集計を確認</Button>
                <Button disabled={!!pending} onClick={() => { setToken(""); setPreview(null); setDraft({ ...row, clients: row.clients.filter(c => view.clients.some(v => v.id === c.clientId)) }); }}>許可を変更</Button>
                <Button disabled={!!pending} onClick={() => { setToken(""); setDraft(null); setPending({ revoke: row.id }); }}>許可を取り消す</Button>
              </SpaceBetween> },
            ]} />
          {preview && !pending && !draft && <McpPreview key={preview.id} clients={preview.clients} tag={view.tag} />}
          {!pending && !draft && <Button onClick={() => { setToken(""); setPreview(null); setDraft({ name: "", clients: [] }); }}>接続を追加</Button>}
          {draft && !pending && <SpaceBetween size="s">
            <FormField label="アプリ名" controlId="mcp-name"><Input value={draft.name} onChange={({ detail }) => setDraft({ ...draft, name: detail.value })} /></FormField>
            <FormField label="閲覧を許可する取引先"><Multiselect options={view.clients.map(c => ({ label: c.name, value: c.id }))}
              placeholder="取引先を選択" selectedOptions={draft.clients.map(c => ({ value: c.clientId, label: name(c.clientId) }))}
              onChange={({ detail }) => setDraft({ ...draft, clients: detail.selectedOptions.map(o =>
                draft.clients.find(c => c.clientId === o.value) ?? { clientId: o.value!, alias: "" }) })} /></FormField>
            {draft.clients.map(c => <FormField key={c.clientId} label={name(c.clientId) + "の別名"}
              description="実名を含まない、接続内で一意の別名を入力してください。">
              <Input value={c.alias} onChange={({ detail }) => setDraft({ ...draft,
                clients: draft.clients.map(item => item === c ? { ...c, alias: detail.value } : item) })} />
            </FormField>)}
            <Button disabled={!valid} onClick={() => setPending(draft)}>渡す内容を確認</Button>
            <Button onClick={() => setDraft(null)}>編集をやめる</Button>
          </SpaceBetween>}
        </>}
        {pending && <SpaceBetween size="s">
          <h2 ref={confirmation} tabIndex={-1}>{stop ? "取得の停止" : "閲覧を許可する範囲"}</h2>
          {stop ? <p>{warning}{"enabled" in pending ? "すべての接続を取り消します。" :
            "revoke" in pending && view.connections.find(c => c.id === pending.revoke)?.name}</p> :
            "clients" in pending && <><p>{pending.name} に渡る別名　{pending.clients.map(c => c.alias).join("、")}</p><p>{fields}</p>
              <p>帰属を確認できない候補の秒数は取得できません。</p></>}
          <Button variant="primary" onClick={() => void save(pending)}>{stop ? "取得を停止" : "この範囲で許可"}</Button>
          <Button onClick={() => setPending(null)}>戻る</Button>
        </SpaceBetween>}
        {token && <FormField controlId="mcp-token" label="接続トークン" description="今回のみ表示します。接続先の Bearer 認証に設定してください。">
          <Input value={token} readOnly />
        </FormField>}
      </>}
    </SpaceBetween></Container>
  </ContentLayout>;
}
