import { useCallback, useEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import ContentLayout from "@cloudscape-design/components/content-layout";
import Header from "@cloudscape-design/components/header";
import SpaceBetween from "@cloudscape-design/components/space-between";
import Toggle from "@cloudscape-design/components/toggle";
import { noteSession } from "../shell/context";
import { Loading, SignedOut } from "../src/states";
import type { MailKind, MailPreferences } from "@project-management/core-server/mail";

const path = "/v1/settings/mail";
type Panel = { kind: "ready"; data: MailPreferences; etag: string; turn: number; saving: boolean; notice: string }
  | { kind: "loading" | "guest" | "error" };

export function MailSettings() {
  const [panel, setPanel] = useState<Panel>({ kind: "loading" });
  const generation = useRef(0);
  const pending = useRef<{ etag: string; request: Promise<Response> } | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);

  const refresh = useCallback(async (notice = "") => {
    const turn = ++generation.current;
    setPanel({ kind: "loading" });
    const write = pending.current;
    const read = () => fetch(path, { cache: "no-store" });
    try {
      let response = await read();
      // The same session may still be committing a write. Confirm its new version before enabling edits.
      if (write && response.ok && response.headers.get("ETag") === write.etag) {
        await write.request.catch(() => {});
        if (generation.current !== turn) return;
        response = await read();
      }
      noteSession(response.status);
      let next: Panel;
      if (response.status === 401) next = { kind: "guest" };
      else {
        const etag = response.headers.get("ETag");
        if (!response.ok || !etag) throw new Error();
        const data: MailPreferences = await response.json();
        if (typeof data.weekly !== "boolean" || typeof data.monthly !== "boolean") throw new Error();
        next = { kind: "ready", data, etag, turn, saving: false, notice };
      }
      if (generation.current === turn) setPanel(next);
    } catch {
      if (generation.current === turn) setPanel({ kind: "error" });
    }
  }, []);

  useEffect(() => {
    const changes = new BroadcastChannel("owner-mail");
    const sessions = new BroadcastChannel("owner-connection");
    channel.current = changes;
    function reload() {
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
      ++generation.current;
      changes.close();
      sessions.close();
      window.removeEventListener("focus", reload);
      window.removeEventListener("pageshow", restored);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh]);

  async function save(kind: MailKind, enabled: boolean) {
    if (panel.kind !== "ready" || panel.turn !== generation.current) return;
    const turn = ++generation.current;
    setPanel({ ...panel, saving: true, notice: "" });
    const request = fetch(path + "/" + kind, { method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": panel.etag }, body: JSON.stringify({ enabled }) });
    pending.current = { etag: panel.etag, request };
    let notice: string;
    try {
      const response = await request;
      if (generation.current !== turn) return;
      if (response.ok) channel.current?.postMessage("mail");
      notice = response.ok ? "メール設定を保存しました。" : response.status === 412
        ? "設定が変更されました。現在の設定を確認してください。" : "保存できません。現在の設定を確認してください。";
    } catch {
      notice = "保存結果を確認できません。現在の設定を確認してください。";
    } finally {
      if (pending.current?.request === request) pending.current = null;
    }
    if (generation.current === turn) await refresh(notice);
  }

  return <ContentLayout header={<Header variant="h1" description="本人宛に送る稼働サマリーを選びます。">メール</Header>}>
    <Container><SpaceBetween size="m">
      {panel.kind === "loading" && <Loading>メール設定を読み込み中</Loading>}
      {panel.kind === "error" && <Alert type="error" action={<Button onClick={() => void refresh()}>再読み込み</Button>}>
        メール設定を取得できません。
      </Alert>}
      {panel.kind === "guest" && <SignedOut>メール設定を表示するには、本人確認のためログインしてください。</SignedOut>}
      {panel.kind === "ready" && <>
        <Toggle checked={panel.data.weekly} disabled={panel.saving} onChange={e => void save("weekly", e.detail.checked)}
          description="前週の登録済みの請求可能時間、未登録の候補時間、稼働率を受け取る">週次サマリー</Toggle>
        <Toggle checked={panel.data.monthly} disabled={panel.saving} onChange={e => void save("monthly", e.detail.checked)}
          description="前月の登録済みの請求可能時間、未登録の候補時間、稼働率と取引先別の実績・契約判定を受け取る">月次サマリー</Toggle>
        <span role="status">{panel.notice}</span>
      </>}
    </SpaceBetween></Container>
  </ContentLayout>;
}
