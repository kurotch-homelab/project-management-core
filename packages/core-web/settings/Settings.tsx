import { lazy, Suspense } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import SpaceBetween from "@cloudscape-design/components/space-between";
import { useConnectionSettings } from "./useConnectionSettings";

const MailSettings = lazy(() => import("./MailSettings"));

export function Settings(props: { loginResult: string | null }) {
  if (new URLSearchParams(location.search).get("section") === "mail") {
    return <Suspense fallback={<p role="status">メール設定を読み込み中</p>}><MailSettings /></Suspense>;
  }
  return <ConnectionSettings {...props} />;
}

function ConnectionSettings({ loginResult }: { loginResult: string | null }) {
  const { panel, busy, refresh, choose, change } = useConnectionSettings(loginResult);

  return <Container header={<Header variant="h1">接続設定</Header>}>
    <SpaceBetween size="m">
      {panel.kind === "loading" && <p role="status">設定を読み込み中</p>}
      {panel.kind === "error" && <Alert type="error" action={<Button disabled={busy} onClick={() => void refresh()}>再試行</Button>}>
        設定を取得できません。
      </Alert>}
      {panel.kind === "guest" && <>
        <p>{panel.message || "本人確認のためログインしてください。"}</p>
        <form method="post" action="/auth/login"><Button formAction="submit" variant="primary">ログイン</Button></form>
      </>}
      {panel.kind === "ready" && <>
        <p>solidtime · {panel.data.organizationId ? "組織を設定済み" : "組織未設定"}</p>
        {panel.data.organizations.length ? <form onSubmit={event => { event.preventDefault(); void change("save"); }}>
          <SpaceBetween size="s">
            <FormField label="接続する組織" controlId="organization">
              <select id="organization" style={{ maxWidth: "100%", font: "inherit" }} value={panel.choice} disabled={busy}
                onChange={event => choose(event.target.value)}>
                <option value="">未接続</option>
                {panel.data.organizations.map(id => <option key={id} value={id}>{id}</option>)}
              </select>
            </FormField>
            <Button formAction="submit" variant="primary" disabled={busy || panel.choice === (panel.data.organizationId ?? "")}>保存</Button>
          </SpaceBetween>
        </form> : <p>サーバーで接続先を設定してください。</p>}
        <Button href="?view=mcp">MCP連携</Button>
        <Button href="?view=settings&amp;section=mail">メール</Button>
        <Button href="?view=extensions">クライアント別の拡張機能</Button>
      </>}
      {(panel.kind === "ready" || panel.kind === "error") && <>
        <Button disabled={busy} onClick={() => void change("logout")}>ログアウト</Button>
        <span role="status">{panel.message}</span>
      </>}
      <Button href="/">ホームに戻る</Button>
    </SpaceBetween>
  </Container>;
}
