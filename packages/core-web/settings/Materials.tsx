import { useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Modal from "@cloudscape-design/components/modal";
import SpaceBetween from "@cloudscape-design/components/space-between";
import { noteSession } from "../shell/context";
import { send, type Workspace } from "./devices";

/** What is kept of one workspace for reports. Its text is not shown. The lines and the button keep one height. */
export function Materials({ workspace, materials, day, ask }: Pick<Workspace, "workspace" | "materials"> & { day(instant: string): string; ask(): void }) {
  if (materials === null) return null;
  return <div className="workspace-materials">
    <div className="device-note"><div className="device-line">報告書の素材 {materials.count.toLocaleString("ja-JP")} 件</div>
      <div className="device-line">{day(materials.firstAt)}〜{day(materials.latestAt)}</div></div>
    <Button ariaLabel={`${workspace}の素材を消す`} onClick={ask}>素材を消す</Button>
  </div>;
}

/** Asks, deletes, and tells what became of it. */
export function DeleteMaterials({ workspace, close, deleted, signedOut }: { workspace: string; close(): void; deleted(message: string): void; signedOut(): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  async function confirm() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const response = await send("/v1/workspaces/delete-materials", "POST", { workspace });
      noteSession(response.status);
      if (response.status === 401) { signedOut(); return; }
      if (!response.ok) throw new Error();
      const { deleted: count }: { deleted: number } = await response.json();
      deleted(`${workspace}の素材 ${count.toLocaleString("ja-JP")} 件を消しました。`);
    } catch {
      setError("消せたか確認できません。もう一度試してください。");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return <Modal visible onDismiss={() => { if (!inFlight.current) close(); }} header="素材を消しますか" closeAriaLabel="閉じる"
    footer={<div className="device-actions">
      <Button variant="link" disabled={busy} onClick={close}>やめる</Button>
      <Button variant="primary" loading={busy} onClick={() => void confirm()}>消す</Button>
    </div>}>
    <SpaceBetween size="m">
      <ul className="device-facts">
        <li>「{workspace}」から届いた会話の文章とコミット件名を、サーバーから消します。元に戻せません。</li>
        <li>消した素材は、端末がもう一度送っても保存しません。作成中の報告書は、残りの素材で作り直します。</li>
        <li>作成済みの下書きと作業時間の記録は残ります。端末のログも消えません。</li>
        <li>これからの素材も送らないようにするには、端末のアプリでこの場所を「時間だけ」か「送らない」にします。</li>
      </ul>
      {error && <Alert type="error">{error}</Alert>}
    </SpaceBetween>
  </Modal>;
}
