import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Box from "@cloudscape-design/components/box";
import Container from "@cloudscape-design/components/container";
import ContentLayout from "@cloudscape-design/components/content-layout";
import ExpandableSection from "@cloudscape-design/components/expandable-section";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import Select from "@cloudscape-design/components/select";
import SpaceBetween from "@cloudscape-design/components/space-between";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import Table from "@cloudscape-design/components/table";
import Toggle from "@cloudscape-design/components/toggle";
import { noteSession } from "../shell/context";
import { ConnectionsLink, EmptyState, Loading, SignedOut } from "../src/states";
import type { ReportEdits } from "../reports/ReportEditor";
import { ReportDrafts } from "./ReportDrafts";
import type { ExtensionDirectory } from "@project-management/core-server";

type View = ExtensionDirectory & { stamp: string | null };
type Item = View["extensions"][number];
type Detail = { id: string; month: string; text: string; stamp: string; version: number };
const endpoint = "/v1/extensions";
const states = {
  queued: ["pending", "予約済み"], running: ["in-progress", "開始済み"], completed: ["success", "完了"],
  denied: ["stopped", "拒否"], failed: ["error", "失敗"],
} as const;
const surfaces = { screen: "画面", api: "API", job: "ジョブ" };

function MonthScreens({ item, open }: { item: Item; open(month: string): void }) {
  const [chosen, setChosen] = useState<string | null>(null);
  if (!item.screenMonths.length) return null;
  const month = chosen !== null && item.screenMonths.includes(chosen) ? chosen : item.screenMonths[0];
  return <SpaceBetween direction="horizontal" size="xs" alignItems="end">
    {item.screenMonths.length > 1 && <FormField label="表示する月">
      <Select selectedOption={{ value: month, label: month }} options={item.screenMonths.map(value => ({ value, label: value }))}
        onChange={({ detail }) => setChosen(detail.selectedOption.value!)} />
    </FormField>}
    <Button onClick={() => open(month)}>{item.name}（{month}）を開く</Button>
  </SpaceBetween>;
}

export function ClientExtensions() {
  const [view, setView] = useState<View | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  const [signedOut, setSignedOut] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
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
    setSignedOut(false);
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
      if (controller.signal.aborted) return;
      noteSession(response.status);
      if (response.status === 401) {
        remember(null);
        setSignedOut(true);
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
    const changes = new BroadcastChannel("owner-connection");
    changes.onmessage = foreground;
    window.addEventListener("focus", foreground);
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      active.current?.abort();
      changes.close();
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

  const client = view?.clients.find(c => c.id === view.clientId);
  return <section ref={section}><ContentLayout header={<Header variant="h1" description="取引先ごとに、導入済みの機能を切り替えます。"
    actions={<Button iconName="refresh" disabled={busy} onClick={() => void load()}>再読み込み</Button>}>クライアント別の拡張機能</Header>}>
    <SpaceBetween size="l">
      {message && <Alert type={view ? "info" : "warning"} action={!view && <ConnectionsLink>接続を確認</ConnectionsLink>}>{message}</Alert>}
      {busy && <Container><Loading>拡張機能を確認中</Loading></Container>}
      {signedOut && <Container><SignedOut>拡張機能を表示するには、本人確認のためログインしてください。</SignedOut></Container>}
      {view && !view.clients.length && <Container><EmptyState title="設定できる拡張機能はありません。">
        サーバーに拡張機能を導入すると、取引先ごとに切り替えられます。
      </EmptyState></Container>}
      {client && <SpaceBetween size="l"><Container>
        <div data-control="client"><FormField label="対象クライアント" controlId="extension-client">
          <Select controlId="extension-client" selectedOption={{ value: client.id, label: client.name }}
            options={view!.clients.map(({ id, name }) => ({ value: id, label: name }))}
            filteringType={view!.clients.length > 10 ? "auto" : "none"} filteringAriaLabel="取引先を検索"
            onChange={({ detail }) => { reportEdits.current.clear(); selected.current = detail.selectedOption.value!; focus.current = "client"; void load(); }} />
        </FormField></div>
      </Container>
      {view!.extensions.map(item => <Container key={item.id}><div data-control={"extension-" + item.id}><SpaceBetween size="m">
        <Toggle checked={item.enabled} onChange={() => void act(item)}>{item.name}</Toggle>
        {item.screenGrantsUnavailable && <Alert type="warning">
          {item.name}の利用許可を確認できません。無効化するか、再読み込みしてください。
        </Alert>}
        {item.reportGrantsUnavailable && <Alert type="warning">報告書の利用許可を確認できません。</Alert>}
        <MonthScreens item={item} open={month => void act(item, month)} />
        {detail?.id === item.id && <Box><span role="status">{detail.text}</span></Box>}
        {item.enabled && !!item.reportMonths?.length && view!.stamp && <ReportDrafts key={JSON.stringify([view!.stamp, item.version])}
          edits={reportEdits.current} clientId={client.id} clientName={client.name} extensionId={item.id} months={item.reportMonths} stamp={view!.stamp} version={item.version} />}
      </SpaceBetween></div></Container>)}
      {view!.history.length > 0 && <ExpandableSection variant="container" headerText="利用履歴" headingTagOverride="h2"
        headerCounter={`（${view!.history.length}）`} expanded={historyOpen} onChange={({ detail }) => setHistoryOpen(detail.expanded)}>
        <Table variant="embedded" items={view!.history} trackBy="id" wrapLines
        ariaLabels={{ tableLabel: "利用履歴" }} columnDefinitions={[
          { id: "extension", header: "機能", isRowHeader: true,
            cell: row => view!.extensions.find(item => item.id === row.extensionId)?.name ?? row.extensionId },
          { id: "month", header: "対象月", cell: row => row.month },
          { id: "surface", header: "利用元", cell: row => surfaces[row.surface] },
          { id: "state", header: "状態", cell: row => <StatusIndicator type={states[row.state][0]}>{states[row.state][1]}</StatusIndicator> },
        ]} />
      </ExpandableSection>}
      </SpaceBetween>}
    </SpaceBetween>
  </ContentLayout></section>;
}
