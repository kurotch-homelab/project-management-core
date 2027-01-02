import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReportEdits } from "./useReportEdits";
import Alert from "@cloudscape-design/components/alert";
import Box from "@cloudscape-design/components/box";
import Modal from "@cloudscape-design/components/modal";
import Button from "@cloudscape-design/components/button";
import FormField from "@cloudscape-design/components/form-field";
import SpaceBetween from "@cloudscape-design/components/space-between";
import Textarea from "@cloudscape-design/components/textarea";
import type { DraftStanding, ReportChange, ReportReview } from "@project-management/core-server";

interface Props {
  edits: ReportEdits;
  extensionId: string;
  jobId: string;
  invalidate(status: number): void;
  url: string; stamp: string; version: number; client: string; period: string; originalVersion: number;
}

/** What the owner should look at again before handing the text on. */
function concerns(standing: DraftStanding | "unread" | null, moved: boolean) {
  const found: string[] = [];
  if (moved) found.push("元の素材の割り当てか、案件の所属が変わりました。");
  if (!standing) return found;
  if (standing === "unread" || standing.time === "unavailable") found.push("作成後に時間記録が変わったかを確認できません。");
  else if (standing.time === "changed") found.push("作成後に時間記録が変わりました。本文の時間や作業が今の記録と合わないことがあります。");
  if (standing !== "unread" && standing.deleted) found.push(`元の素材のうち ${standing.deleted} 件を削除しました。本文には、その内容が残っていることがあります。`);
  return found;
}

export function ReportEditor({ url, stamp, version, client, period, originalVersion, invalidate, edits, extensionId, jobId }: Props) {
  const controlId = useId();
  const [review, setReview] = useState<ReportReview | null>(null);
  const [standing, setStanding] = useState<DraftStanding | "unread" | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  const [asked, setAsked] = useState(false);
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);
  const request = useCallback(async (path: string, signal: AbortSignal, change?: ReportChange) => {
    const response = await fetch(path, {
      method: change ? "POST" : "GET", cache: "no-store", mode: "same-origin", redirect: "error", signal,
      headers: { "Extension-View-Scope": stamp, "Extension-Setting-Version": String(version),
        ...(change && { "Content-Type": "application/json" }) },
      body: change && JSON.stringify(change),
    });
    if (!signal.aborted && [401, 403, 404, 409, 503].includes(response.status)) invalidate(response.status);
    return response;
  }, [stamp, version, invalidate]);

  const watch = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => watch.current?.abort(), []);
  /** Reads the sources again. The text can be used in the meantime, so a failure only says that it is unknown. */
  const look = useCallback(async () => {
    watch.current?.abort();
    const { signal } = watch.current = new AbortController();
    setStanding(null);
    try {
      const response = await fetch(url + "/standing", { cache: "no-store", mode: "same-origin", redirect: "error", signal,
        headers: { "Extension-View-Scope": stamp, "Extension-Setting-Version": String(version) } });
      if (!response.ok) throw new Error();
      const value: DraftStanding = await response.json();
      if (!signal.aborted) setStanding(value);
    } catch { if (!signal.aborted) setStanding("unread"); }
  }, [url, stamp, version]);

  const load = useCallback(async () => {
    if (active.current && !active.current.signal.aborted) return;
    const op = new AbortController();
    active.current = op;
    setBusy(true);
    setMessage("");
    try {
      const response = await request(url, op.signal);
      if (!response.ok) throw new Error();
      const data: ReportReview = await response.json();
      const latest = data.revisions.at(-1);
      if (!latest || data.originalVersion !== originalVersion) throw new Error();
      if (op.signal.aborted) return;
      setReview(data);
      if (data.current) void look();
      const draft = edits.get(extensionId);
      const sameOriginal = draft && draft.stamp === stamp && draft.version === version && draft.period === period &&
        draft.jobId === jobId && draft.originalVersion === originalVersion;
      if (sameOriginal && data.current && draft.revision === latest.revision && draft.approvedAt === latest.approvedAt) {
        setMessage("未保存の修正を復元しました。内容を確認して保存してください。");
      } else {
        const saved = sameOriginal && latest.revision === draft.revision + 1 && latest.body === draft.body;
        if (saved) edits.delete(extensionId); else edits.refuse(extensionId);
        if (sameOriginal) {
          setMessage(saved ? `修正は本文 ${latest.revision} 版に保存されています。`
            : "原本・本文版または承認状態が変わりました。書きかけの文は「保存できなかった文」に移しました。");
        }
      }
    } catch {
      if (!op.signal.aborted) setMessage("この版を取得できません。対象と利用許可を確認して再取得してください。");
    } finally {
      if (!op.signal.aborted) { active.current = null; setBusy(false); }
    }
  }, [url, request, originalVersion, look, edits, extensionId, jobId, period, stamp, version]);
  useEffect(() => { void load(); }, [load]);

  const latest = review?.revisions.at(-1);
  // The page keeps the only copy of an unsaved text, so giving it up there also changes what is shown here.
  const draft = edits.get(extensionId);
  const body = draft?.jobId === jobId ? draft.body : latest?.body ?? "";
  const dirty = !!latest && latest.body !== body;
  const warnings = review?.current ? concerns(standing, !!review.moved) : [];
  function edit(value: string) {
    if (!latest || busy) return;
    setMessage("");
    if (value === latest.body) edits.delete(extensionId);
    else edits.set(extensionId, { stamp, version, client, period, jobId, originalVersion, revision: latest.revision, approvedAt: latest.approvedAt, body: value });
  }

  async function act(action: "save" | "approve" | "export", moved = false) {
    if (active.current || !review?.current || !latest || (action !== "save" && dirty)) return;
    const op = new AbortController();
    active.current = op;
    setBusy(true);
    setMessage("");
    try {
      const { revision } = latest;
      let response;
      if (action === "export") {
        response = await request(url + "/" + revision + "/markdown", op.signal);
        if (response.ok) {
          const filename = response.headers.get("Content-Disposition")?.match(/^attachment; filename="([\w.-]+\.md)"$/)?.[1];
          if (!filename || !response.headers.get("Content-Type")?.startsWith("text/markdown")) throw new Error();
          const blob = await response.blob();
          if (op.signal.aborted) return;
          const download = document.createElement("a");
          download.href = URL.createObjectURL(blob);
          download.download = filename;
          download.click();
          setTimeout(() => URL.revokeObjectURL(download.href), 1000);
          setMessage(`原本 ${originalVersion}・本文 ${revision} 版のダウンロードを開始しました。`);
          return;
        }
      } else {
        const change: ReportChange = action === "save" ? { action, revision, approved: !!latest.approvedAt, body } : { action, revision, ...(moved && { moved: true as const }) };
        response = await request(url, op.signal, change);
        if (response.ok && !op.signal.aborted) {
          active.current = null;
          setReview(null);
          await load();
          return;
        }
      }
      throw new Error();
    } catch {
      if (!op.signal.aborted) {
        setReview(null);
        setMessage("操作結果を確認できません。利用許可と保存済みの履歴を再取得してください。");
      }
    } finally {
      if (active.current === op && !op.signal.aborted) { active.current = null; setBusy(false); }
    }
  }

  return <section aria-label="報告書の確認"><SpaceBetween size="s">
    <h3 style={{ overflowWrap: "anywhere" }}>{client}　{period}　原本 {originalVersion}</h3>
    {message && <p role="status">{message}</p>}
    {!review && <Button disabled={busy} onClick={() => void load()}>本文と履歴を再取得</Button>}
    <Modal visible={asked} onDismiss={() => setAsked(false)} header="次の点を確認して承認しますか" closeAriaLabel="閉じる"
      footer={<Box float="right"><SpaceBetween direction="horizontal" size="xs">
        <Button onClick={() => setAsked(false)}>やめる</Button>
        <Button variant="primary" onClick={() => { setAsked(false); void act("approve", true); }}>確認したので承認</Button>
      </SpaceBetween></Box>}>
      <ul>{warnings.map(text => <li key={text}>{text}</li>)}</ul>
      <p>{client}に出してよい内容だけかを確認してください。新しい版を作成すると、今の素材と記録で書き直します。</p>
    </Modal>
    {review && latest && <>
      {review.current ? <>
        {warnings.length > 0 && <div style={{ marginBottom: 12 }}><Alert type="warning" header="承認や提出の前に確認してください">
          <ul>{warnings.map(text => <li key={text}>{text}</li>)}</ul>
          {standing !== "unread" && !!standing?.deleted && !latest.approvedAt && period.length === 10 && <p>この日報は、承認するまで月報の材料に使いません。</p>}
        </Alert></div>}
        <FormField label={`報告書本文（${latest.revision} 版）`} controlId={controlId}>
          <Textarea controlId={controlId} value={body} rows={7} readOnly={busy}
            onChange={({ detail }) => edit(detail.value)} />
        </FormField>
        <p role="status">{dirty ? "未保存の変更があります。修正を保存してから承認してください。"
          : `本文 ${latest.revision} 版　${latest.approvedAt ? "承認済み" : "未承認"}`}</p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <Button disabled={busy || !dirty || !body.trim()} onClick={() => void act("save")}>修正を保存</Button>
          <Button disabled={busy || dirty || !!latest.approvedAt || !standing} onClick={() => { if (warnings.length) setAsked(true); else void act("approve"); }}>この版を承認</Button>
          <Button disabled={busy || dirty || !latest.approvedAt} onClick={() => void act("export")}>Markdownを出力</Button>
        </div>
      </> : <>
        <p>過去の原本です。最新の原本から修正・承認・出力できます。</p>
        <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{latest.body}</p>
      </>}
      <details><summary>本文と承認の履歴</summary>
        <ol>{review.revisions.map(row => <li key={row.revision}>
          本文 {row.revision} 版（{row.revision === 1 ? "生成時の原本" : "保存済みの修正"}）　
          {row.approvedAt ? <>承認済み　<time dateTime={row.approvedAt}>{new Date(row.approvedAt).toLocaleString("ja-JP")}</time></> : "未承認"}
          <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{row.body}</p>
        </li>)}</ol>
      </details>
    </>}
  </SpaceBetween></section>;
}
