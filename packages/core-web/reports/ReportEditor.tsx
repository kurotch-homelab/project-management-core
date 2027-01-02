import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReportEdits } from "./useReportEdits";
import Box from "@cloudscape-design/components/box";
import Modal from "@cloudscape-design/components/modal";
import Button from "@cloudscape-design/components/button";
import FormField from "@cloudscape-design/components/form-field";
import SpaceBetween from "@cloudscape-design/components/space-between";
import Textarea from "@cloudscape-design/components/textarea";
import type { ReportChange, ReportReview } from "@project-management/core-server";

export interface UnsavedReport {
  stamp: string;
  version: number;
  period: string;
  jobId: string;
  originalVersion: number;
  revision: number;
  approvedAt: string | null;
  body: string;
}

interface Props {
  edits: ReportEdits;
  extensionId: string;
  jobId: string;
  invalidate(status: number): void;
  url: string; stamp: string; version: number; client: string; period: string; originalVersion: number;
}

export function ReportEditor({ url, stamp, version, client, period, originalVersion, invalidate, edits, extensionId, jobId }: Props) {
  const controlId = useId();
  const [review, setReview] = useState<ReportReview | null>(null);
  const [body, setBody] = useState("");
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
      const draft = edits.get(extensionId);
      const sameOriginal = draft && draft.stamp === stamp && draft.version === version && draft.period === period &&
        draft.jobId === jobId && draft.originalVersion === originalVersion;
      if (sameOriginal && data.current && draft.revision === latest.revision && draft.approvedAt === latest.approvedAt) {
        setBody(draft.body);
        setMessage("未保存の修正を復元しました。内容を確認して保存してください。");
      } else {
        setBody(latest.body);
        edits.delete(extensionId);
        if (sameOriginal) {
          setMessage(latest.revision === draft.revision + 1 && latest.body === draft.body
            ? `修正は本文 ${latest.revision} 版に保存されています。`
            : "原本・本文版または承認状態が変わりました。保存済みの履歴を確認してください。");
        }
      }
    } catch {
      if (!op.signal.aborted) setMessage("この版を取得できません。対象と利用許可を確認して再取得してください。");
    } finally {
      if (!op.signal.aborted) { active.current = null; setBusy(false); }
    }
  }, [url, request, originalVersion, edits, extensionId, jobId, period, stamp, version]);
  useEffect(() => { void load(); }, [load]);

  const latest = review?.revisions.at(-1);
  const dirty = !!latest && latest.body !== body;
  function edit(value: string) {
    if (!latest || busy) return;
    setBody(value);
    setMessage("");
    if (value === latest.body) edits.delete(extensionId);
    else edits.set(extensionId, { stamp, version, period, jobId, originalVersion, revision: latest.revision, approvedAt: latest.approvedAt, body: value });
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
          setBody("");
          await load();
          return;
        }
      }
      throw new Error();
    } catch {
      if (!op.signal.aborted) {
        setReview(null);
        setBody("");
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
    <Modal visible={asked} onDismiss={() => setAsked(false)} header="割り当てが変わった下書きを承認しますか" closeAriaLabel="閉じる"
      footer={<Box float="right"><SpaceBetween direction="horizontal" size="xs">
        <Button onClick={() => setAsked(false)}>やめる</Button>
        <Button variant="primary" onClick={() => { setAsked(false); void act("approve", true); }}>確認したので承認</Button>
      </SpaceBetween></Box>}>
      <p>作成後に、元の素材の割り当てか案件の所属が変わりました。{client}に出してよい内容だけかを確認してください。作り直すと、今の割り当てで書き直します。</p>
    </Modal>
    {review && latest && <>
      {review.current ? <>
        <FormField label={`報告書本文（${latest.revision} 版）`} controlId={controlId}>
          <Textarea controlId={controlId} value={body} rows={7} readOnly={busy}
            onChange={({ detail }) => edit(detail.value)} />
        </FormField>
        <p role="status">{dirty ? "未保存の変更があります。修正を保存してから承認してください。"
          : `本文 ${latest.revision} 版　${latest.approvedAt ? "承認済み" : "未承認"}`}</p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <Button disabled={busy || !dirty || !body.trim()} onClick={() => void act("save")}>修正を保存</Button>
          <Button disabled={busy || dirty || !!latest.approvedAt} onClick={() => { if (review.moved) setAsked(true); else void act("approve"); }}>この版を承認</Button>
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
