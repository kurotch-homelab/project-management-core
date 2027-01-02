import { useCallback, useEffect, useRef, useState } from "react";
import Box from "@cloudscape-design/components/box";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import Header from "@cloudscape-design/components/header";
import Modal from "@cloudscape-design/components/modal";
import SpaceBetween from "@cloudscape-design/components/space-between";
import type { MaterialWorkspace } from "@project-management/core-server";
import { Loading } from "../src/states";
import { useShown } from "../src/useShown";

const date = (value: string) => new Date(value).toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo" });

/** The materials kept for the owner by workspace, and the way to delete them. Their text is not shown here. */
export function ReportMaterials() {
  const [rows, setRows] = useState<MaterialWorkspace[] | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  const [asked, setAsked] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);
  const heading = useRef<HTMLDivElement>(null);
  const { shown, list, more } = useShown(rows?.length ?? 0, 10);

  const load = useCallback(async (note = "") => {
    active.current?.abort();
    const controller = active.current = new AbortController();
    setBusy(true);
    try {
      const response = await fetch("/v1/report-materials", { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error();
      const data: { workspaces: MaterialWorkspace[] } = await response.json();
      if (controller.signal.aborted) return;
      setRows(data.workspaces);
      setMessage(note);
    } catch {
      if (!controller.signal.aborted) { setRows(null); setMessage("保存している素材を取得できません。"); }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }, []);
  useEffect(() => {
    void load();
    return () => active.current?.abort();
  }, [load]);

  async function remove(workspace: string) {
    setAsked(null);
    setBusy(true);
    let note = "消した結果を確認できません。今の件数を表示しています。";
    try {
      const response = await fetch("/v1/report-materials/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workspace }) });
      if (response.ok) note = `「${workspace}」の素材 ${(await response.json() as { deleted: number }).deleted} 件を消しました。`;
    } catch { /* The list below tells what is left. */ }
    await load(note);
    heading.current?.focus();
  }

  return <Container header={<Header variant="h2" description="端末から届いた会話の文章とコミット件名です。120日で自動的に消えます。">保存している素材</Header>}>
    <div ref={heading} tabIndex={-1}><SpaceBetween size="s">
      {message && <p role="status">{message}</p>}
      {busy && !rows && <Loading>素材を確認中</Loading>}
      {!busy && !rows && <Button onClick={() => void load()}>再試行</Button>}
      {rows?.length === 0 && <p>素材はまだありません。端末アプリで作業場所を「時間と報告書の素材」にすると届きます。</p>}
      {!!rows?.length && <ul className="report-jobs" ref={list}>{rows.slice(0, shown).map(row => <li key={row.workspace}><div className="report-job">
        <div><Box variant="strong">{row.workspace}</Box><Box color="text-body-secondary">{row.count} 件　{date(row.firstAt)}〜{date(row.latestAt)}</Box></div>
        <Button disabled={busy} ariaLabel={`${row.workspace} の素材を消す`} onClick={() => setAsked(row.workspace)}>素材を消す</Button>
      </div></li>)}</ul>}
      {more}
    </SpaceBetween></div>
    <Modal visible={asked !== null} onDismiss={() => setAsked(null)} header="素材を消しますか" closeAriaLabel="閉じる"
      footer={<Box float="right"><SpaceBetween direction="horizontal" size="xs">
        <Button onClick={() => setAsked(null)}>やめる</Button>
        <Button variant="primary" onClick={() => void remove(asked!)}>消す</Button>
      </SpaceBetween></Box>}>
      <p style={{ overflowWrap: "anywhere" }}>「{asked}」の会話の文章とコミット件名をサーバーから消します。元に戻せません。作成中の文章は、残りの素材で作り直します。</p>
      <p>作成済みの下書きは残ります。端末のログも消えません。</p>
    </Modal>
  </Container>;
}
