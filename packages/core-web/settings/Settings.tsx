import Alert from "@cloudscape-design/components/alert";
import Box from "@cloudscape-design/components/box";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import ContentLayout from "@cloudscape-design/components/content-layout";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import Select from "@cloudscape-design/components/select";
import SpaceBetween from "@cloudscape-design/components/space-between";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import { useUnsaved } from "../shell/context";
import type { ConnectionPanel } from "../shell/contract";
import { Loaded } from "../shell/Loaded";
import { Steady } from "../shell/Steady";
import { EmptyState, Loading, SignedOut } from "../src/states";
import { useConnectionSettings } from "./useConnectionSettings";

const none = { value: "", label: "選択しない" };

export function ConnectionsPage({ panels }: { panels: ConnectionPanel[] }) {
  return <ContentLayout header={<Header variant="h1" description="時間記録の取得元と、連携するサービスを設定します。">接続</Header>}>
    <SpaceBetween size="l">
      <OrganizationSettings />
      {panels.map(({ id, title, load }) => <Container key={id} header={<Header variant="h2">{title}</Header>}>
        <Steady id={"panel-" + id}><Loaded kind="panel" title={title} load={load} /></Steady>
      </Container>)}
    </SpaceBetween>
  </ContentLayout>;
}

function OrganizationSettings() {
  const { panel, busy, refresh, choose, save } = useConnectionSettings(new URLSearchParams(location.search).get("login"));
  useUnsaved(panel.kind === "ready" && panel.choice !== (panel.data.organizationId ?? ""));

  return <Container header={<Header variant="h2" description="請求実績、取引先、案件を solidtime から読み取ります。">時間記録の組織</Header>}><Steady id="organization">
    {panel.kind === "loading" && <Loading>設定を読み込み中</Loading>}
    {panel.kind === "error" && <Alert type="error" action={<Button disabled={busy} onClick={() => void refresh()}>再試行</Button>}>
      設定を取得できません。
    </Alert>}
    {panel.kind === "guest" && <SpaceBetween size="s">
      {panel.message && <Alert type="warning">{panel.message}</Alert>}
      <SignedOut>接続を設定するには、本人確認のためログインしてください。</SignedOut>
    </SpaceBetween>}
    {panel.kind === "ready" && (!panel.data.organizations.length
      ? <EmptyState title="選べる組織がありません">サーバーで接続先を設定してください。</EmptyState>
      : <form onSubmit={event => { event.preventDefault(); void save(); }}><SpaceBetween size="m">
        <div>
          <StatusIndicator type={panel.data.organizationId ? "info" : "pending"}>
            {panel.data.organizationId ? "組織を選択済み" : "組織は未選択"}
          </StatusIndicator>
          {panel.data.organizationId && <Box variant="small" display="block">
            この表示は選択だけを示します。読み取れているかは「稼働の概要」で確認できます。
          </Box>}
        </div>
        <FormField label="組織" controlId="organization">
          <Select controlId="organization" disabled={busy}
            selectedOption={panel.choice ? { value: panel.choice, label: panel.choice } : none}
            options={[none, ...panel.data.organizations.map(id => ({ value: id, label: id }))]}
            onChange={({ detail }) => choose(detail.selectedOption.value!)} />
        </FormField>
        <Button formAction="submit" variant="primary" disabled={busy || panel.choice === (panel.data.organizationId ?? "")}>保存</Button>
      </SpaceBetween></form>)}
    {panel.kind !== "guest" && <Box margin={{ top: "s" }}><span role="status">{panel.message}</span></Box>}
  </Steady></Container>;
}
