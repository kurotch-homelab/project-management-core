import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import SpaceBetween from "@cloudscape-design/components/space-between";
import Toggle from "@cloudscape-design/components/toggle";
import type { ReportEdits } from "../reports/ReportEditor";
import { ReportDrafts } from "./ReportDrafts";
import type { ExtensionDirectory } from "@project-management/core-server";

type View = ExtensionDirectory & { stamp: string | null };
type Item = View["extensions"][number];
type Detail = { id: string; month: string; text: string; stamp: string; version: number };
const endpoint = "/v1/extensions";
const states = { queued: "予約済み", running: "開始済み", completed: "完了", denied: "拒否", failed: "失敗" };
const surfaces = { screen: "画面", api: "API", job: "ジョブ" };

export function ClientExtensions() {
  const [view, setView] = useState<View | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  const [detail, setDetail] = useState<Detail | null>(null);
  const active = useRef<AbortController | null>(null);
  const ready = useRef(false);
  const reportEdits = useRef<ReportEdits>(new Map());
  const selected = useRef<string | null>(typeof history.state?.extensionClient === "string" ? history.state.extensionClient : null);
  const focus = useRef<string | null>(null);
  const section = useRef<HTMLElement>(null);

  const suspend = useCallback(() => {
    ready.current = false;
    active.current?.abort();
    setView(null);
    setDetail(null);
    setMessage("");
    setBusy(true);
  }, []);

  const load = useCallback(async (note = "", result?: Detail) => {
    suspend();
    const controller = new AbortController();
    active.current = controller;
    function remember(clientId: string | null) {
      selected.current = clientId;
      if (history.state?.extensionClient !== clientId) history.replaceState({ ...history.state, extensionClient: clientId }, "");
    }
    const read = (client: string | null) => fetch(endpoint + (client ? "?" + new URLSearchParams({ clientId: client }) : ""),
      { cache: "no-store", signal: controller.signal });
    try {
      let response = await read(selected.current);
      if (!controller.signal.aborted && [401, 403, 404, 409].includes(response.status)) reportEdits.current.clear();
      if (response.status === 404 && selected.current) response = await read(null);
      if (response.status === 401) {
        if (!controller.signal.aborted) {
          remember(null);
          setMessage("拡張機能を表示するには接続設定でログインしてください。");
        }
        return;
      }
      if (!response.ok) throw new Error();
      const data: ExtensionDirectory = await response.json();
      if (controller.signal.aborted) return;
      const stamp = response.headers.get("Extension-View-Scope");
      for (const [extensionId, draft] of reportEdits.current) {
        const item = data.extensions.find(item => item.id === extensionId);
        if (stamp !== draft.stamp || !item?.enabled || item.version !== draft.version ||
            (!item.reportGrantsUnavailable && !item.reportMonths?.includes(draft.period.slice(0, 7)))) reportEdits.current.delete(extensionId);
      }
      remember(data.clientId);
      ready.current = true;
      setView({ ...data, stamp });
      setMessage(note);
      if (result && result.stamp === stamp) {
        const current = data.extensions.some(item => item.id === result.id && item.enabled &&
          item.version === result.version && item.screenMonths.includes(result.month));
        if (current) setDetail(result);
        else setMessage("操作は完了しました。設定が変わったため、結果を表示できません。");
      }
    } catch {
      if (!controller.signal.aborted) setMessage("拡張機能の設定を取得できません。");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }, [suspend]);

  useEffect(() => {
    const foreground = () => { if (document.visibilityState === "visible") void load(); };
    const visibility = () => { if (document.visibilityState === "hidden") suspend(); else foreground(); };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) foreground(); };
    void load();
    window.addEventListener("focus", foreground);
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      active.current?.abort();
      window.removeEventListener("focus", foreground);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [load, suspend]);

  useLayoutEffect(() => {
    if (busy || !focus.current) return;
    const row = [...(section.current?.querySelectorAll<HTMLElement>("[data-control]") ?? [])]
      .find(el => el.dataset.control === focus.current);
    (row?.querySelector<HTMLElement>("input,select,button") ?? section.current?.querySelector<HTMLElement>("button"))?.focus();
    focus.current = null;
  }, [busy]);

  async function act(item: Item, month?: string) {
    if (!ready.current || !view?.clientId || !view.stamp) return;
    const { stamp } = view;
    const url = [endpoint, encodeURIComponent(view.clientId), encodeURIComponent(item.id)].join("/");
    suspend();
    const controller = new AbortController();
    active.current = controller;
    focus.current = "extension-" + item.id;
    try {
      const headers = { "Extension-View-Scope": stamp, "Content-Type": "application/json" };
      const response = month
        ? await fetch(url + "/" + month + "/screen", { method: "POST", signal: controller.signal,
            headers: { ...headers, "Extension-Setting-Version": String(item.version) } })
        : await fetch(url, { method: "PUT", headers, signal: controller.signal,
          body: JSON.stringify({ enabled: !item.enabled, version: item.version }) });
      if (controller.signal.aborted) return;
      if (response.status === 409) return void load("設定が変更されました。現在の設定を確認してください。");
      if (!response.ok) throw new Error();
      const text: string | undefined = month ? (await response.json()).text : undefined;
      if (!controller.signal.aborted) void load(month ? "" : "設定を保存しました。",
        month && text !== undefined ? { month, text, stamp, id: item.id, version: item.version } : undefined);
    } catch {
      if (!controller.signal.aborted) void load("操作結果を確認できません。現在の設定と履歴を確認してください。");
    }
  }

  return <section ref={section}><Container header={<Header variant="h1"
    actions={<Button disabled={busy} onClick={() => void load()}>再読み込み</Button>}>クライアント別の拡張機能</Header>}>
    <SpaceBetween size="m">
      {busy && <p role="status">拡張機能を確認中</p>}
      {message && <Alert type={view ? "info" : "warning"}>{message}</Alert>}
      {view && !view.clients.length && <p>設定できる拡張機能はありません。</p>}
      {view?.clientId && <><FormField label="対象クライアント" controlId="extension-client">
        <div data-control="client"><select id="extension-client" style={{ maxWidth: "100%", font: "inherit" }} value={view.clientId}
          onChange={event => { reportEdits.current.clear(); selected.current = event.target.value; focus.current = "client"; void load(); }}>
          {view.clients.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></div>
      </FormField>
      {view.extensions.map(item => <div key={item.id} data-control={"extension-" + item.id}><SpaceBetween size="xs">
        <Toggle checked={item.enabled} onChange={() => void act(item)}>{item.name}</Toggle>
        {item.screenGrantsUnavailable && <Alert type="warning">
          {item.name}の利用許可を確認できません。無効化するか、再読み込みしてください。
        </Alert>}
        {item.reportGrantsUnavailable && <Alert type="warning">報告書の利用許可を確認できません。</Alert>}
        {item.enabled && !!item.reportMonths?.length && view.stamp && <ReportDrafts key={JSON.stringify([view.stamp, item.version])}
          edits={reportEdits.current} clientId={view.clientId!} clientName={view.clients.find(c => c.id === view.clientId)!.name} extensionId={item.id} months={item.reportMonths} stamp={view.stamp} version={item.version} />}
        {item.screenMonths.map(month => <Button key={month} onClick={() => void act(item, month)}>
          {item.name}（{month}）を開く
        </Button>)}
        {detail?.id === item.id && <p role="status">{detail.text}</p>}
      </SpaceBetween></div>)}
      {view.history.length > 0 && <><Header variant="h2">利用履歴</Header>
        <ul>{view.history.map(row => <li key={row.id}>
          {view.extensions.find(item => item.id === row.extensionId)?.name ?? row.extensionId}　{row.month}　{surfaces[row.surface]}　{states[row.state]}
        </li>)}</ul></>}
      </>}
      <Button href="?view=settings">接続設定へ戻る</Button>
    </SpaceBetween>
  </Container></section>;
}
