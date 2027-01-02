import { useCallback, useEffect, useRef, useState } from "react";
import type { ReportProvider, ReportSettings } from "@project-management/core-server";

/** Automatic drafts of one client, the preferred AI and the devices that write. Null until it is known. */
export function useReportSettings(clientId: string, extensionId: string) {
  const path = `/v1/report-settings/${encodeURIComponent(clientId)}/${encodeURIComponent(extensionId)}`;
  const [settings, setSettings] = useState<ReportSettings | null>(null);
  const [failed, setFailed] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  const active = useRef<AbortController | null>(null);

  const load = useCallback(async (note = "") => {
    active.current?.abort();
    const controller = active.current = new AbortController();
    setBusy(true);
    try {
      const response = await fetch(path, { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error();
      const data: ReportSettings = await response.json();
      if (controller.signal.aborted) return;
      setSettings(data);
      setFailed(false);
      setMessage(note);
    } catch {
      if (controller.signal.aborted) return;
      setFailed(true);
      setMessage("自動作成と端末の設定を取得できません。");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }, [path]);
  useEffect(() => {
    void load();
    return () => active.current?.abort();
  }, [load]);

  async function save(url: string, value: unknown) {
    active.current?.abort();
    const controller = active.current = new AbortController();
    setBusy(true);
    setMessage("");
    let note = "設定を保存しました。";
    try {
      const response = await fetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value), signal: controller.signal });
      if (response.status === 409) note = "ほかの画面で設定が変わっていました。今の設定を表示しています。";
      else if (!response.ok) throw new Error();
    } catch { note = "保存の結果を確認できません。今の設定を表示しています。"; }
    if (!controller.signal.aborted) await load(note);
  }
  return { settings, failed, message, busy, load,
    setAutomatic: (enabled: boolean) => save(path + "/automatic", { enabled, version: settings!.automatic.version }),
    setProvider: (preferred: ReportProvider) => save("/v1/report-provider", { preferred, version: settings!.provider.version }) };
}
