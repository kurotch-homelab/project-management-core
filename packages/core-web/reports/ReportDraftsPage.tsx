import Alert from "@cloudscape-design/components/alert";
import Box from "@cloudscape-design/components/box";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import ContentLayout from "@cloudscape-design/components/content-layout";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import Link from "@cloudscape-design/components/link";
import Select from "@cloudscape-design/components/select";
import SpaceBetween from "@cloudscape-design/components/space-between";
import { labels } from "../projects/names";
import { useSite } from "../shell/context";
import { Steady } from "../shell/Steady";
import { ConnectionsLink, EmptyState, Loading, Notice, SignedOut } from "../src/states";
import { useExtensionDirectory, type ExtensionView } from "../src/useExtensionDirectory";
import { ReportDrafts } from "./ReportDrafts";
import { RefusedReports } from "./RefusedReports";
import { useReportEdits } from "./useReportEdits";

type Item = ExtensionView["extensions"][number];

export function ReportDraftsPage() {
  const edits = useReportEdits();
  const { view, message, busy, signedOut, load, select } = useExtensionDirectory({
    failure: "報告書の設定を取得できません。",
    onLost: () => edits.refuseAll(),
    onRead({ extensions, stamp }) {
      for (const [extensionId, draft] of edits.entries()) {
        const item = extensions.find(item => item.id === extensionId);
        if (stamp !== draft.stamp || !item?.enabled || item.version !== draft.version ||
            (!item.reportGrantsUnavailable && !item.reportMonths?.includes(draft.period.slice(0, 7)))) edits.refuse(extensionId);
      }
    },
  });
  const site = useSite();
  const names = labels(view?.clients ?? []);
  const clientId = view?.clientId;
  const client = clientId ? names.get(clientId) : undefined;
  const providers = view?.extensions.filter(item => item.reports) ?? [];
  const devices = site.href("devices");
  const settings = clientId ? site.href("extensions", { client: clientId }) : null;

  function content(item: Item) {
    if (!item.enabled) return <EmptyState title={`${client}では「${item.name}」が無効です。`}
      action={settings && <Button href={settings}>拡張機能の設定を開く</Button>}>
      「クライアント別の拡張機能」で有効にすると、この取引先の下書きを作成できます。作成済みの下書きも再び表示されます。
    </EmptyState>;
    if (item.reportGrantsUnavailable) return <Alert type="warning">報告書の利用許可を確認できません。時間をおいて再読み込みしてください。</Alert>;
    if (!item.reportMonths?.length || !view!.stamp) return <EmptyState title="報告書を作成できる月がありません。">
      この取引先に許可された月ができると、ここで選べます。
    </EmptyState>;
    return <ReportDrafts key={JSON.stringify([view!.stamp, item.version])} edits={edits} clientId={clientId!} clientName={client!}
      extensionId={item.id} months={item.reportMonths} stamp={view!.stamp} version={item.version} />;
  }

  return <ContentLayout header={<Header variant="h1" description="取引先と期間を選び、日報・月報の下書きを作成、修正、承認、出力します。"
    actions={<Button iconName="refresh" disabled={busy} onClick={() => void load()}>再読み込み</Button>}>報告書の下書き</Header>}>
    <SpaceBetween size="l">
      <Notice>{view && message && <Alert type="info">{message}</Alert>}</Notice>
      {!view && message && <Alert type="warning" action={<ConnectionsLink>接続を確認</ConnectionsLink>}>{message}</Alert>}
      <RefusedReports edits={edits} />
      {busy && <Container><Loading>報告書の設定を確認中</Loading></Container>}
      {signedOut && <Container><SignedOut>報告書を表示するには、本人確認のためログインしてください。</SignedOut></Container>}
      {view && !client && <Container><EmptyState title="報告書を作成できる取引先がありません。">
        報告書に対応した拡張機能を導入し、時間記録サービスに取引先を登録すると、ここで選べます。
      </EmptyState></Container>}
      {client && !providers.length && <Container><EmptyState title="報告書に対応した拡張機能が導入されていません。">
        サーバーに導入すると、取引先ごとに下書きを作成できます。
      </EmptyState></Container>}
      {client && providers.length > 0 && <SpaceBetween size="l">
        <Container><FormField label="対象クライアント" controlId="report-client">
          <Select controlId="report-client" selectedOption={{ value: clientId!, label: client }}
            options={view!.clients.map(({ id }) => ({ value: id, label: names.get(id) }))}
            filteringType={view!.clients.length > 10 ? "auto" : "none"} filteringAriaLabel="取引先を検索"
            onChange={({ detail }) => edits.giveUp(null, () => select(detail.selectedOption.value!))} />
        </FormField></Container>
        {/* No heading follows the last one, so it may have any length. */}
        {providers.map((item, index) => <Container key={item.id} header={<Header variant="h2">{item.name}</Header>}>{index < providers.length - 1 ? <Steady id={`reports-${clientId}-${item.id}`}>{content(item)}</Steady> : content(item)}</Container>)}
        {devices && <Box>端末から届いた素材は、<Link href={devices}>「端末」の作業場所</Link>で件数を確かめ、いつでも消せます。</Box>}
      </SpaceBetween>}
    </SpaceBetween>
  </ContentLayout>;
}
