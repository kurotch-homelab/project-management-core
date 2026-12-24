import { useEffect, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import SpaceBetween from "@cloudscape-design/components/space-between";

type SettingsData = { organizations: string[]; organizationId: string | null };

export function Settings({ loginResult }: { loginResult: string | null }) {
  const [data, setData] = useState<SettingsData | null>(null);
  const [state, setState] = useState<"loading" | "guest" | "ready" | "error">("loading");
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [revision, setRevision] = useState(0);

  function signedOut() {
    setData(null);
    setChoice("");
    setMessage("");
    setState("guest");
  }
  function show(settings: SettingsData) {
    setData(settings);
    setChoice(settings.organizationId ?? "");
    setState("ready");
  }
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch("/v1/settings", { signal: controller.signal, cache: "no-store" });
        if (response.status === 401) return signedOut();
        if (!response.ok) throw new Error();
        show(await response.json());
      } catch {
        if (!controller.signal.aborted) setState("error");
      }
    }
    void load();
    function restore(event: PageTransitionEvent) {
      if (event.persisted) setRevision(value => value + 1);
    }
    window.addEventListener("pageshow", restore);
    return () => {
      controller.abort();
      window.removeEventListener("pageshow", restore);
    };
  }, [revision]);

  async function change(logout: boolean) {
    setBusy(true);
    setMessage("");
    try {
      const response = logout ? await fetch("/auth/logout", { method: "POST" }) : await fetch("/v1/settings", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ organizationId: choice || null }),
      });
      if (response.status === 401) return signedOut();
      if (!response.ok) throw new Error();
      if (logout) return signedOut();
      show(await response.json());
      setMessage("接続設定を保存しました。");
    } catch {
      setMessage(logout ? "ログアウトできません。再度お試しください。" : "保存できません。接続先と組織の設定を確認してください。");
    } finally {
      setBusy(false);
    }
  }

  return <Container header={<Header variant="h1">接続設定</Header>}>
    <SpaceBetween size="m">
      {state === "loading" && <p role="status">設定を読み込み中</p>}
      {state === "error" && <Alert type="error" action={<Button onClick={() => setRevision(value => value + 1)}>再試行</Button>}>
        設定を取得できません。
      </Alert>}
      {state === "guest" && <>
        <p>{loginResult === "unavailable" ? "ログインを利用できません。サーバーの認証設定を確認してください。"
          : loginResult === "denied" ? "このアカウントではログインできません。" : "本人確認のためログインしてください。"}</p>
        <form method="post" action="/auth/login"><Button formAction="submit" variant="primary">ログイン</Button></form>
      </>}
      {state === "ready" && data && <>
        <p>solidtime · {data.organizationId ? "接続中" : "未接続"}</p>
        {data.organizations.length ? <form onSubmit={event => { event.preventDefault(); void change(false); }}>
          <SpaceBetween size="s">
            <FormField label="接続する組織" controlId="organization">
              <select id="organization" style={{ maxWidth: "100%", font: "inherit" }} value={choice} disabled={busy}
                onChange={event => { setChoice(event.target.value); setMessage(""); }}>
                <option value="">未接続</option>
                {data.organizations.map(id => <option key={id} value={id}>{id}</option>)}
              </select>
            </FormField>
            <Button formAction="submit" variant="primary" disabled={busy || choice === (data.organizationId ?? "")}>保存</Button>
          </SpaceBetween>
        </form> : <p>サーバーで接続先を設定してください。</p>}
        <Button disabled={busy} onClick={() => void change(true)}>ログアウト</Button>
        <span role="status">{message}</span>
      </>}
      <Button href="/">ホームに戻る</Button>
    </SpaceBetween>
  </Container>;
}
