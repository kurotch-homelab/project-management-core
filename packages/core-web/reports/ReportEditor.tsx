import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReportEdits } from "./useReportEdits";
import Alert from "@cloudscape-design/components/alert";
import Box from "@cloudscape-design/components/box";
import Modal from "@cloudscape-design/components/modal";
import Button from "@cloudscape-design/components/button";
import SpaceBetween from "@cloudscape-design/components/space-between";
import type { DraftStanding, ReportChange, ReportTextChange, ShownReview } from "@project-management/core-server";
import { firstProblem, misfit } from "@project-management/core-server/reports/fields";
import { isUnreadable, isWhole, partsOf, sameFrame, sameTexts, textsOf, type ShownRevision } from "./parts";
import { ReportText, type PartProblem } from "./ReportText";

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

/** A revision that is only shown. */
function Saved({ row, label }: { row: ShownRevision; label: string }) {
  return <>{isUnreadable(row) && <p>書式を読み取れません。提出に使う印も含めて、保存した形のまま表示しています。</p>}<ReportText parts={partsOf(row)} label={label} /></>;
}

export function ReportEditor({ url, stamp, version, client, period, originalVersion, invalidate, edits, extensionId, jobId }: Props) {
  const [review, setReview] = useState<ShownReview | null>(null);
  const [standing, setStanding] = useState<DraftStanding | "unread" | null>(null);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<PartProblem | null>(null);
  const [busy, setBusy] = useState(true);
  const [asked, setAsked] = useState(false);
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);
  const request = useCallback(async (path: string, signal: AbortSignal, change?: ReportChange | ReportTextChange) => {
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
      const data: ShownReview = await response.json();
      const latest = data.revisions.at(-1);
      if (!latest || data.originalVersion !== originalVersion) throw new Error();
      if (op.signal.aborted) return;
      setReview(data);
      if (data.current) void look();
      const draft = edits.get(extensionId);
      const sameOriginal = draft && draft.stamp === stamp && draft.version === version && draft.period === period &&
        draft.jobId === jobId && draft.originalVersion === originalVersion;
      if (sameOriginal && data.current && draft.revision === latest.revision && draft.approvedAt === latest.approvedAt &&
        sameFrame(draft.parts, partsOf(latest))) {
        setMessage("未保存の修正を復元しました。内容を確認して保存してください。");
      } else {
        const saved = sameOriginal && latest.revision === draft.revision + 1 &&
          // A text in one piece can have been divided by the save.
          (isWhole(draft.parts) ? draft.parts[0].text === latest.body : sameFrame(draft.parts, partsOf(latest)) && sameTexts(draft.parts, partsOf(latest)));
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
  const parts = draft?.jobId === jobId ? draft.parts : latest ? partsOf(latest) : [];
  const dirty = !!latest && !sameTexts(parts, partsOf(latest));
  const warnings = review?.current ? concerns(standing, !!review.moved) : [];
  function edit(index: number, text: string) {
    if (!latest || busy) return;
    setMessage("");
    setProblem(null);
    const changed = parts.with(index, { ...parts[index], text });
    if (sameTexts(changed, partsOf(latest))) edits.delete(extensionId);
    else edits.set(extensionId, { stamp, version, client, period, jobId, originalVersion, revision: latest.revision, approvedAt: latest.approvedAt, parts: changed });
  }

  /** Shows it at the field, which may be folded. */
  function tell(found: PartProblem) {
    const sections = parts.flatMap((part, index) => part.kind === "fixed" && part.section && index < found.index ? [index] : []);
    edits.setOpen(jobId, [...sections.slice(-1), found.index], true);
    setProblem(found);
  }

  async function act(action: "save" | "approve" | "export", moved = false) {
    if (active.current || !review?.current || !latest || (action !== "save" && dirty)) return;
    const saved = partsOf(latest);
    // What was saved before may stay while other texts are put right. An approval stands for all of them.
    const wrong = action === "save" ? firstProblem(parts, (part, _, index) => part.text === saved[index].text ? null : misfit(part)) : action === "approve" ? firstProblem(parts) : null;
    if (wrong !== null) {
      setMessage("");
      tell({ index: wrong.index, text: wrong.reason });
      return;
    }
    const op = new AbortController();
    active.current = op;
    setBusy(true);
    setMessage("");
    setProblem(null);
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
        const change: ReportChange | ReportTextChange = action === "save" ? { action: "saveTexts", revision, approved: !!latest.approvedAt, texts: textsOf(parts) } : { action, revision, ...(moved && { moved: true as const }) };
        response = await request(url, op.signal, change);
        if (response.ok && !op.signal.aborted) {
          active.current = null;
          setReview(null);
          await load();
          return;
        }
      }
      if (response.status === 422) {
        const refusal: { code: "unreadable" } | { code: "looksFixed"; text: number | null } | { code: "invalidText"; text: number; error: string } = await response.json();
        if (op.signal.aborted) return;
        if (refusal.code === "unreadable") {
          setReview(null);
          setMessage("書式を読み取れないため、承認も出力もしていません。本文と履歴を再取得してください。");
          return;
        }
        const { text } = refusal, index = text === null ? -1 : parts.findIndex((part, at) => part.kind === "text" && textsOf(parts.slice(0, at)).length === text);
        const reason = refusal.code === "invalidText" ? refusal.error : "プログラムが付ける印や見出しと同じ形の行があり、保存していません。その行を書き換えてから、もう一度保存してください。書いた文は残っています。";
        if (index < 0) setMessage(reason); else tell({ index, text: reason });
        return;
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
        {isUnreadable(latest) && <div style={{ marginBottom: 12 }}><Alert type="warning" header="書式を読み取れません">
          提出に使う印と本文を見分けられないため、保存した形の全文をそのまま表示しています。印を直して保存するか、新しい版を作成してください。直しても読み取れないときは、拡張機能の導入元に確認してください。
          読み取れるまで、この版は承認も出力もできません。{period.length === 10 && "月報の材料にも使いません。"}
        </Alert></div>}
        <ReportText parts={parts} editing={{ saved: partsOf(latest), edit, busy, problem,
          isOpen: index => edits.isOpen(jobId, index), setOpen: (indexes, open) => edits.setOpen(jobId, indexes, open) }} label={`報告書本文（${latest.revision} 版）`} />
        {!isWhole(parts) && <p>見出しはプログラムが付けたもので、修正できません。出力するファイルには、画面に出していない提出用の印も入ります。</p>}
        {/* Known only after the text is on screen, and needed where it is approved. */}
        {warnings.length > 0 && <div style={{ marginBottom: 12 }}><Alert type="warning" header="承認や提出の前に確認してください">
          <ul>{warnings.map(text => <li key={text}>{text}</li>)}</ul>
          {standing !== "unread" && !!standing?.deleted && !latest.approvedAt && period.length === 10 && <p>この日報は、承認するまで月報の材料に使いません。</p>}
        </Alert></div>}
        <p role="status">{dirty ? "未保存の変更があります。修正を保存してから承認してください。"
          : `本文 ${latest.revision} 版　${latest.approvedAt ? "承認済み" : "未承認"}`}</p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <Button disabled={busy || !dirty || !parts.some(part => part.text.trim())} onClick={() => void act("save")}>修正を保存</Button>
          <Button disabled={busy || dirty || !!latest.approvedAt || !standing || isUnreadable(latest)} onClick={() => { if (warnings.length && firstProblem(parts) === null) setAsked(true); else void act("approve"); }}>この版を承認</Button>
          <Button disabled={busy || dirty || !latest.approvedAt || isUnreadable(latest)} onClick={() => void act("export")}>Markdownを出力</Button>
        </div>
      </> : <>
        <p>過去の原本です。最新の原本から修正・承認・出力できます。</p>
        <Saved row={latest} label={`報告書本文（${latest.revision} 版）`} />
      </>}
      <details><summary>本文と承認の履歴</summary>
        <ol>{review.revisions.map(row => <li key={row.revision}>
          本文 {row.revision} 版（{row.revision === 1 ? "生成時の原本" : "保存済みの修正"}）　
          {row.approvedAt ? <>承認済み　<time dateTime={row.approvedAt}>{new Date(row.approvedAt).toLocaleString("ja-JP")}</time></> : "未承認"}
          <Saved row={row} label={`本文 ${row.revision} 版`} />
        </li>)}</ol>
      </details>
    </>}
  </SpaceBetween></section>;
}
