import { useLayoutEffect, useRef, useState } from "react";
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
import { labels } from "../projects/names";
import { useSite } from "../shell/context";
import { Steady } from "../shell/Steady";
import { ConnectionsLink, EmptyState, Loading, Notice, SignedOut } from "../src/states";
import { useExtensionDirectory, type ExtensionView } from "../src/useExtensionDirectory";

type Item = ExtensionView["extensions"][number];
type Detail = { view: ExtensionView; id: string; text: string };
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
  const { view, message, setMessage, busy, signedOut, load, begin, select } = useExtensionDirectory({ failure: "拡張機能の設定を取得できません。" });
  const [historyOpen, setHistoryOpen] = useState(false);
  /** A result belongs to the view it was read with and disappears with it. */
  const [detail, setDetail] = useState<Detail | null>(null);
  const focus = useRef<string | null>(null);
  const section = useRef<HTMLElement>(null);
  const site = useSite();

  useLayoutEffect(() => {
    if (busy || !focus.current) return;
    const row = [...(section.current?.querySelectorAll<HTMLElement>("[data-control]") ?? [])]
      .find(el => el.dataset.control === focus.current);
    (row?.querySelector<HTMLElement>("input,select,button") ?? section.current?.querySelector<HTMLElement>("button"))?.focus();
    focus.current = null;
  }, [busy]);

  async function act(item: Item, month?: string) {
    if (!view?.clientId || !view.stamp) return;
    const { stamp } = view;
    const url = [endpoint, encodeURIComponent(view.clientId), encodeURIComponent(item.id)].join("/");
    const controller = begin();
    if (!controller) return;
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
      if (controller.signal.aborted) return;
      if (!month || text === undefined) return void load(month ? "" : "設定を保存しました。");
      void load("", next => {
        const current = next.stamp === stamp && next.extensions.some(row => row.id === item.id && row.enabled &&
          row.version === item.version && row.screenMonths.includes(month));
        if (current) setDetail({ view: next, id: item.id, text });
        else if (next.stamp === stamp) setMessage("操作は完了しました。設定が変わったため、結果を表示できません。");
      });
    } catch {
      if (!controller.signal.aborted) void load("操作結果を確認できません。現在の設定と履歴を確認してください。");
    }
  }

  const client = view?.clients.find(c => c.id === view.clientId);
  const names = labels(view?.clients ?? []);
  const drafts = client ? site.href("report-drafts", { client: client.id }) : null;
  return <section ref={section}><ContentLayout header={<Header variant="h1" description="取引先ごとに、導入済みの機能を切り替えます。"
    actions={<Button iconName="refresh" disabled={busy} onClick={() => void load()}>再読み込み</Button>}>クライアント別の拡張機能</Header>}>
    <SpaceBetween size="l">
      <Notice>{view && message && <Alert type="info">{message}</Alert>}</Notice>
      {!view && message && <Alert type="warning" action={<ConnectionsLink>接続を確認</ConnectionsLink>}>{message}</Alert>}
      {busy && <Container><Loading>拡張機能を確認中</Loading></Container>}
      {signedOut && <Container><SignedOut>拡張機能を表示するには、本人確認のためログインしてください。</SignedOut></Container>}
      {view && !view.clients.length && <Container><EmptyState title="設定できる拡張機能はありません。">
        サーバーに拡張機能を導入すると、取引先ごとに切り替えられます。
      </EmptyState></Container>}
      {client && <SpaceBetween size="l"><Container>
        <div data-control="client"><FormField label="対象クライアント" controlId="extension-client">
          <Select controlId="extension-client" selectedOption={{ value: client.id, label: names.get(client.id) }}
            options={view!.clients.map(({ id }) => ({ value: id, label: names.get(id) }))}
            filteringType={view!.clients.length > 10 ? "auto" : "none"} filteringAriaLabel="取引先を検索"
            onChange={({ detail }) => { focus.current = "client"; select(detail.selectedOption.value!); }} />
        </FormField></div>
      </Container>
      <Steady id={"extensions-" + client.id}><SpaceBetween size="l">{view!.extensions.map(item => <Container key={item.id}><div data-control={"extension-" + item.id}><SpaceBetween size="m">
        <Toggle checked={item.enabled} onChange={() => void act(item)}>{item.name}</Toggle>
        {item.screenGrantsUnavailable && <Alert type="warning">
          {item.name}の利用許可を確認できません。無効化するか、再読み込みしてください。
        </Alert>}
        <MonthScreens item={item} open={month => void act(item, month)} />
        {detail?.view === view && detail?.id === item.id && <Box><span role="status">{detail.text}</span></Box>}
        {item.enabled && item.reports && drafts && <Button href={drafts}>報告書の下書きを開く</Button>}
      </SpaceBetween></div></Container>)}</SpaceBetween></Steady>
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
