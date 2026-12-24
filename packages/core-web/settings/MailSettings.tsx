import { useCallback, useEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import Header from "@cloudscape-design/components/header";
import SpaceBetween from "@cloudscape-design/components/space-between";
import Toggle from "@cloudscape-design/components/toggle";
import type { MailKind, MailPreferences } from "@project-management/core-server/mail";

const path = "/v1/settings/mail";
type Panel = { kind: "ready"; data: MailPreferences; etag: string } | { kind: "loading" | "guest" | "error" };

export default function MailSettings() {
  const [panel, setPanel] = useState<Panel>({ kind: "loading" });
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const active = useRef(false);
  const writing = useRef(false);
  const channel = useRef<BroadcastChannel | null>(null);

  const refresh = useCallback(async () => {
    const turn = ++generation.current;
    try {
      const response = await fetch(path, { cache: "no-store" });
      let next: Panel;
      if (response.status === 401) next = { kind: "guest" };
      else {
        const etag = response.headers.get("ETag");
        if (!response.ok || !etag) throw new Error();
        const data: MailPreferences = await response.json();
        if (typeof data.weekly !== "boolean" || typeof data.monthly !== "boolean") throw new Error();
        next = { kind: "ready", data, etag };
      }
      if (generation.current === turn) setPanel(next);
    } catch {
      if (generation.current === turn) setPanel({ kind: "error" });
    }
  }, []);

  useEffect(() => {
    active.current = true;
    const changes = new BroadcastChannel("owner-mail");
    const sessions = new BroadcastChannel("owner-connection");
    channel.current = changes;
    function reload() {
      setNotice("");
      void refresh();
    }
    function visible() { if (document.visibilityState === "visible") reload(); }
    function restored(event: PageTransitionEvent) { if (event.persisted) reload(); }
    changes.onmessage = reload;
    sessions.onmessage = reload;
    window.addEventListener("focus", reload);
    window.addEventListener("pageshow", restored);
    document.addEventListener("visibilitychange", visible);
    void refresh();
    return () => {
      active.current = false;
      ++generation.current;
      changes.close();
      sessions.close();
      window.removeEventListener("focus", reload);
      window.removeEventListener("pageshow", restored);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh]);

  async function save(kind: MailKind, enabled: boolean) {
    if (writing.current || panel.kind !== "ready") return;
    writing.current = true;
    ++generation.current;
    setBusy(true);
    setNotice("");
    try {
      const response = await fetch(path + "/" + kind, { method: "PUT",
        headers: { "Content-Type": "application/json", "If-Match": panel.etag }, body: JSON.stringify({ enabled }) });
      if (!active.current) return;
      if (response.ok) channel.current?.postMessage("mail");
      setNotice(response.ok ? "メール設定を保存しました。" : response.status === 412
        ? "設定が変更されました。現在の設定を確認してください。" : "保存できません。現在の設定を確認してください。");
    } catch {
      if (active.current) setNotice("保存結果を確認できません。現在の設定を確認してください。");
    } finally {
      if (active.current) {
        await refresh();
        if (active.current) setBusy(false);
      }
      writing.current = false;
    }
  }

  return <Container header={<Header variant="h1">メール</Header>}>
    <SpaceBetween size="m">
      {panel.kind === "loading" && <p role="status">メール設定を読み込み中</p>}
      {panel.kind === "error" && <Alert type="error" action={<Button onClick={() => void refresh()}>再読み込み</Button>}>
        メール設定を取得できません。
      </Alert>}
      {panel.kind === "guest" && <p>メール設定を開くには接続設定でログインしてください。</p>}
      {panel.kind === "ready" && <>
        <Toggle checked={panel.data.weekly} disabled={busy} onChange={e => void save("weekly", e.detail.checked)}
          description="前週の登録済みの請求可能時間、未登録の候補時間、稼働率を受け取る">週次サマリー</Toggle>
        <Toggle checked={panel.data.monthly} disabled={busy} onChange={e => void save("monthly", e.detail.checked)}
          description="前月の登録済みの請求可能時間、未登録の候補時間、稼働率と取引先別の実績・契約判定を受け取る">月次サマリー</Toggle>
        <span role="status">{notice}</span>
      </>}
      <Button href="?view=settings">接続設定へ戻る</Button>
    </SpaceBetween>
  </Container>;
}
