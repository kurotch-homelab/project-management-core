import Box from "@cloudscape-design/components/box";
import Button from "@cloudscape-design/components/button";
import ExpandableSection from "@cloudscape-design/components/expandable-section";
import FormField from "@cloudscape-design/components/form-field";
import Link from "@cloudscape-design/components/link";
import Select from "@cloudscape-design/components/select";
import SpaceBetween from "@cloudscape-design/components/space-between";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import Toggle from "@cloudscape-design/components/toggle";
import { useId } from "react";
import { useSite } from "../shell/context";
import { providerNames, reasonText } from "./generation";
import type { useReportSettings } from "./useReportSettings";

const options = (["claude", "codex"] as const).map(value => ({ value, label: providerNames[value] }));

export function ReportAutomation({ state, clientName }: { state: ReturnType<typeof useReportSettings>; clientName: string }) {
  const { settings, names, failed, message, busy } = state;
  const id = useId();
  const devices = useSite().href("devices");
  return <ExpandableSection headerText="自動作成と文章を作る端末" headingTagOverride="h3">
    <SpaceBetween size="m">
      {message && <p role="status">{message}</p>}
      {failed && <Button onClick={() => void state.load()} disabled={busy}>再試行</Button>}
      {settings && <>
        <Toggle checked={settings.automatic.enabled} disabled={busy} onChange={({ detail }) => void state.setAutomatic(detail.checked)}
          description="翌日の朝5時以降に前の日の日報、毎月1日の朝5時以降に前の月の月報を作ります。素材がない期間と、下書きがある期間、オンにする前に終わった期間には作りません。多いときは数日に分けます。提出はしません。">
          {clientName}の日報と月報を自動で作成
        </Toggle>
        {settings.automatic.enabled && settings.automatic.problem && <StatusIndicator type="warning">
          自動作成を始められない期間があります：{reasonText(settings.automatic.problem)}。{settings.automatic.halted ? "拡張機能を更新するか、報告機能を設定し直すと再開します" : "時間をおいて再試行します"}
        </StatusIndicator>}
        <FormField label="先に使うツール" description="端末の Claude Code と Codex のどちらで先に作るかを選びます。全取引先に共通です。使えないときは、もう一方で作ります。" controlId={id}>
          <Select controlId={id} disabled={busy} selectedOption={options.find(option => option.value === settings.provider.preferred)!} options={options}
            onChange={({ detail }) => void state.setProvider(detail.selectedOption.value as "claude" | "codex")} />
        </FormField>
        <div>
          <Box variant="strong">文章を作る端末</Box>
          {settings.devices.length ? <ul className="report-unused">{settings.devices.map(device => <li key={device.number}>
            {names.get(device.number) ?? device.name ?? "名前のない端末"}　{device.providers.map(name => providerNames[name]).join("、")}{"　"}
            <StatusIndicator type={device.active ? "success" : "stopped"}>{device.active ? "待機中" : "応答なし"}</StatusIndicator>
          </li>)}</ul> : <p>まだありません。端末アプリで「このPCで報告書の文章を作る」をオンにすると、ここに出ます。</p>}
          {devices && <Link href={devices}>端末を開く</Link>}
        </div>
      </>}
    </SpaceBetween>
  </ExpandableSection>;
}
