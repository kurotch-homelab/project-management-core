import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Box from "@cloudscape-design/components/box";
import Button from "@cloudscape-design/components/button";
import Link from "@cloudscape-design/components/link";
import SpaceBetween from "@cloudscape-design/components/space-between";
import type { ReportJob } from "@project-management/core-server";
import { useSite } from "../shell/context";
import { Loading } from "../src/states";
import { providerNames, sourceText, unusedReasons } from "./generation";

interface Props { job: ReportJob; url: string; headers: Record<string, string>; busy: boolean; act(action: "cancel" | "bullets"): void; again(): void; look(): void }

/** What a draft by a device is made from, what was left out, and what the owner can do meanwhile. */
export function GenerationDetails({ job, url, headers, busy, act, again, look }: Props) {
  const site = useSite();
  const [shown, setShown] = useState(false);
  const { generation } = job;
  if (!generation) return null;
  const { sources } = generation;
  const unused = sources?.unused ?? [];
  const assignable = unused.some(row => row.reason !== "unconfirmed"), unconfirmed = unused.some(row => row.reason === "unconfirmed");
  const devices = site.href("devices"), projects = site.href("projects");
  return <SpaceBetween size="xs">
    <Box color="text-body-secondary">
      {[generation.origin === "auto" && "自動作成", job.state === "completed" && generation.provider && `${providerNames[generation.provider]} で作成`, sourceText(generation)]
        .filter(Boolean).join("　")}
      {!!sources?.workspaces.length && <div>作業場所：{sources.workspaces.join("、")}</div>}
    </Box>
    {unused.length > 0 && <div>
      <Box color="text-body-secondary">使わなかった素材</Box>
      <ul className="report-unused">{unused.slice(0, 10).map(row => <li key={row.workspace + row.reason}>{row.workspace}：{row.count} 件（{unusedReasons[row.reason]}）</li>)}
        {unused.length > 10 && <li>ほか {unused.length - 10} か所</li>}</ul>
      <SpaceBetween direction="horizontal" size="s">
        {assignable && devices && <Link href={devices}>作業場所の割り当てを直す</Link>}
        {unconfirmed && projects && <Link href={projects}>案件の所属を直す</Link>}
      </SpaceBetween>
    </div>}
    {job.state === "pending" && <SpaceBetween direction="horizontal" size="xs">
      <Button disabled={busy} onClick={() => act("bullets")}>箇条書きで作る</Button>
      <Button disabled={busy} onClick={() => act("cancel")}>作成を取り消す</Button>
    </SpaceBetween>}
    {job.state === "failed" && generation.reason === "rewriteLimit" && <div><Button disabled={busy} onClick={again}>今の内容で作り直す</Button></div>}
    {job.state === "completed" && <Button ariaExpanded={shown} onClick={() => setShown(!shown)}>{shown ? "元の素材を閉じる" : "元の素材を見る"}</Button>}
    {shown && <Evidence moved={!!job.moved} restarted={look} url={`${url}/${job.id}/materials`} headers={headers} />}
  </SpaceBetween>;
}

interface Row { id: string; workspace: string; day: string; at: string | null; kind: "request" | "reply" | "commit" | null; text: string | null }
const kinds = { request: "依頼", reply: "報告", commit: "コミット" };

function Evidence({ url, headers, moved, restarted }: { url: string; headers: Record<string, string>; moved: boolean;
  /** The rest of the page may name what has just gone from here. */ restarted(): void }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [hidden, setHidden] = useState(0);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(true);
  const [note, setNote] = useState("");
  const active = useRef<AbortController | null>(null);
  const version = useRef<string | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const notice = useRef<HTMLDivElement>(null);
  const focus = useRef<number | "notice" | null>(null);
  const request = useRef(headers);
  request.current = headers;
  async function read(offset: number, signal: AbortSignal) {
    const response = await fetch(`${url}?offset=${offset}`, { headers: request.current, cache: "no-store", signal });
    if (!response.ok) throw new Error();
    return await response.json() as { version: string; total: number; hidden: number; materials: Row[] };
  }
  /** `recheck` looks whether the pages shown are still right, and leaves them alone if they are. */
  async function load(offset: number, recheck = false) {
    active.current?.abort();
    const controller = active.current = new AbortController();
    setBusy(true);
    setMessage("");
    try {
      let data = await read(offset, controller.signal);
      if (controller.signal.aborted) return;
      const known = version.current;
      if (recheck && data.version === known) return;
      const changed = known !== null && data.version !== known;
      if (changed) {
        // The pages shown so far may hold what was deleted or belongs to another client by now. Nothing of them stays.
        setRows([]);
        setTotal(null);
        if (offset) data = await read(0, controller.signal);
        if (controller.signal.aborted) return;
      }
      setNote(changed ? "割り当てか素材が変わったため、最初から読み直しました。" : "");
      focus.current = changed ? "notice" : offset || null;
      version.current = data.version;
      setTotal(data.total);
      setHidden(data.hidden);
      setRows(rows => offset && !changed ? [...rows, ...data.materials] : data.materials);
      if (changed && !recheck) restarted();
    } catch {
      if (controller.signal.aborted) return;
      // Without an answer it is unknown whether the earlier pages may still be shown.
      version.current = null;
      setRows([]);
      setTotal(null);
      setHidden(0);
      setNote("");
      setMessage("元の素材を取得できません。");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    version.current = null;
    void load(0);
    return () => active.current?.abort();
  }, [url]);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    void load(0, true);
  }, [moved]);
  // The button that was pressed can be gone. Go on with the first new row, or with the reason for starting over.
  useLayoutEffect(() => {
    const next = focus.current;
    focus.current = null;
    if (next === "notice") notice.current?.focus();
    else if (next !== null) (list.current?.children[next] as HTMLElement | undefined)?.focus();
  }, [rows]);
  return <section aria-label="元の素材"><SpaceBetween size="s">
    {message && <Alert type="warning" action={<Button onClick={() => void load(0)}>再試行</Button>}>{message}</Alert>}
    <div role="status" ref={notice} tabIndex={-1}>{note}</div>
    {hidden > 0 && <p>{hidden} 件は、割り当てが変わったため表示しません。</p>}
    {total === 0 && hidden === 0 && <p>この下書きに使った素材はありません。</p>}
    {/* The text comes from conversations. It is only ever shown as text. */}
    <ol className="report-evidence" ref={list}>{rows.map(row => <li key={row.id} tabIndex={-1}>
      <Box color="text-body-secondary">{row.at ? new Date(row.at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", dateStyle: "short", timeStyle: "short" }) : row.day}
        {row.kind && `　${kinds[row.kind]}`}　{row.workspace}</Box>
      {row.text === null ? <p>この素材は消去済みです。</p> : <p>{row.text}</p>}
    </li>)}</ol>
    {busy && <Loading asked>元の素材を読み込み中</Loading>}
    {total !== null && rows.length < total && !busy && !message && <div className="shown-more">
      <Button onClick={() => void load(rows.length)}>さらに表示</Button><span>{total}件のうち{rows.length}件を表示中</span></div>}
  </SpaceBetween></section>;
}
