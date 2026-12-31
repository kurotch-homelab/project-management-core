import { useCallback, useEffect, useRef, useState } from "react";
import { noteSession } from "../shell/context";

type SettingsData = { organizations: string[]; organizationId: string | null };
type Ready = { kind: "ready"; message: string; data: SettingsData; choice: string; tag: string | null };
type Panel = { kind: "loading" | "guest"; message: string } | Ready
  | { kind: "error"; message: string; draft?: Ready };

function draft(panel?: Panel) {
  return panel?.kind === "error" ? panel.draft : panel?.kind === "ready" ? panel : undefined;
}

function ready(data: SettingsData, tag: string | null, panel?: Panel): Ready {
  const previous = draft(panel);
  if (previous && tag && tag === previous.tag && previous.data.organizationId === data.organizationId &&
      (previous.choice === "" || data.organizations.includes(previous.choice))) {
    return { ...previous, data, message: panel?.kind === "error" ? "" : previous.message };
  }
  return { kind: "ready", data, tag, choice: data.organizationId ?? "", message: "" };
}

export function useConnectionSettings(loginResult: string | null) {
  const [panel, setPanel] = useState<Panel>({ kind: "loading", message: "" });
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const version = useRef(0);
  const writing = useRef(false);
  const channel = useRef<BroadcastChannel | null>(null);
  const loginNotice = useRef(loginResult === "unavailable" ? "ログインを利用できません。サーバーの認証設定を確認してください。"
    : loginResult === "denied" ? "このアカウントではログインできません。" : "");

  const refresh = useCallback(async () => {
    const request = ++version.current;
    try {
      const response = await fetch("/v1/settings", { cache: "no-store" });
      if (request !== version.current) return;
      noteSession(response.status);
      if (response.status === 401) {
        setPanel({ kind: "guest", message: loginNotice.current });
        return;
      }
      if (!response.ok) throw new Error();
      const data: SettingsData = await response.json();
      if (request !== version.current) return;
      loginNotice.current = "";
      setPanel(previous => ready(data, response.headers.get("ETag"), previous));
    } catch {
      if (request === version.current) setPanel(previous => ({ kind: "error", message: "", draft: draft(previous) }));
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    function visible() {
      if (document.visibilityState === "visible") void refresh();
    }
    function restored(event: PageTransitionEvent) {
      if (event.persisted) void refresh();
    }
    // Messages posted here do not come back to this page.
    const changes = channel.current = new BroadcastChannel("owner-connection");
    changes.onmessage = () => void refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("pageshow", restored);
    return () => {
      mounted.current = false;
      ++version.current;
      changes.close();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("pageshow", restored);
    };
  }, [refresh]);

  async function save() {
    if (writing.current || panel.kind !== "ready") return;
    const request = ++version.current;
    writing.current = true;
    setBusy(true);
    setPanel(previous => ({ ...previous, message: "" }));
    try {
      const response = await fetch("/v1/settings", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ organizationId: panel.choice || null }),
      });
      if (response.ok) {
        // The page can be left while the write is on its way. Its own channel is closed by then.
        const changes = mounted.current ? channel.current! : new BroadcastChannel("owner-connection");
        changes.postMessage("changed");
        if (changes !== channel.current) changes.close();
      }
      if (!mounted.current) return;
      if (response.status === 401 && request === version.current) {
        noteSession(401);
        setPanel({ kind: "guest", message: "" });
        return;
      }
      if (response.status === 409) {
        await refresh();
        return;
      }
      if (!response.ok) throw new Error();
      const data: SettingsData = await response.json();
      if (!mounted.current) return;
      if (request === version.current) {
        setPanel({ ...ready(data, response.headers.get("ETag")), message: "組織の選択を保存しました。" });
      } else {
        // A foreground read overlapped the save. Read the current session and
        // selection after the write instead of applying its older response.
        void refresh();
      }
    } catch {
      if (mounted.current) {
        const message = "保存できません。接続先と組織の設定を確認してください。";
        setPanel(previous => previous.kind === "guest" ? previous : { ...previous, message });
      }
    } finally {
      writing.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  function choose(choice: string) {
    setPanel(previous => previous.kind === "ready" ? { ...previous, choice, message: "" } : previous);
  }
  return { panel, busy, refresh, choose, save };
}
