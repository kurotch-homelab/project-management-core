import { useCallback, useEffect, useRef, useState } from "react";
import type { ExtensionDirectory } from "@project-management/core-server";
import { noteReports, noteSession } from "../shell/context";

export type ExtensionView = ExtensionDirectory & { stamp: string | null };
const endpoint = "/v1/extensions";

interface Options {
  /** Shown when the settings cannot be read. */
  failure: string;
  /** Runs before a new view is shown. */
  onRead?(view: ExtensionView): void;
  /** The session, the scope or the client is no longer the one that was shown. */
  onLost?(): void;
}

// A client that is part of the address stays part of it.
function remember(clientId: string | null) {
  const url = new URL(location.href);
  if (url.searchParams.has("client")) {
    if (clientId) url.searchParams.set("client", clientId); else url.searchParams.delete("client");
  }
  if (history.state?.extensionClient !== clientId || url.href !== location.href) {
    history.replaceState({ ...history.state, extensionClient: clientId }, "", url);
  }
}

/** The extension settings of one client. They are hidden while they are being checked, and read again whenever the owner returns. */
export function useExtensionDirectory(options: Options) {
  const [view, setView] = useState<ExtensionView | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  const [signedOut, setSignedOut] = useState(false);
  const active = useRef<AbortController | null>(null);
  const ready = useRef(false);
  const latest = useRef(options);
  latest.current = options;
  const [initial] = useState(() => new URLSearchParams(location.search).get("client") ??
    (typeof history.state?.extensionClient === "string" ? history.state.extensionClient as string : null));
  const selected = useRef(initial);

  const suspend = useCallback(() => {
    ready.current = false;
    active.current?.abort();
    setView(null);
    setMessage("");
    setSignedOut(false);
    setBusy(true);
  }, []);

  const load = useCallback(async (note = "", shown?: (view: ExtensionView) => void) => {
    suspend();
    const controller = new AbortController();
    active.current = controller;
    const choose = (clientId: string | null) => { selected.current = clientId; remember(clientId); };
    const read = (client: string | null) => fetch(endpoint + (client ? "?" + new URLSearchParams({ clientId: client }) : ""),
      { cache: "no-store", signal: controller.signal });
    try {
      let response = await read(selected.current);
      if (!controller.signal.aborted && [401, 403, 404, 409].includes(response.status)) latest.current.onLost?.();
      if (response.status === 404 && selected.current) response = await read(null);
      if (controller.signal.aborted) return;
      if (response.status === 401) {
        noteSession(401);
        choose(null);
        setSignedOut(true);
        return;
      }
      if (!response.ok) throw new Error();
      const data: ExtensionDirectory = await response.json();
      if (controller.signal.aborted) return;
      noteReports(data.extensions.some(item => item.reports));
      noteSession(response.status);
      const next = { ...data, stamp: response.headers.get("Extension-View-Scope") };
      latest.current.onRead?.(next);
      choose(data.clientId);
      ready.current = true;
      setView(next);
      setMessage(note);
      shown?.(next);
    } catch {
      if (!controller.signal.aborted) setMessage(latest.current.failure);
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

  /** Hide the view for one change. Returns null when there is no checked view to change. */
  function begin() {
    if (!ready.current) return null;
    suspend();
    return active.current = new AbortController();
  }
  function select(clientId: string) {
    selected.current = clientId;
    void load();
  }
  return { view, message, setMessage, busy, signedOut, load, begin, select };
}
