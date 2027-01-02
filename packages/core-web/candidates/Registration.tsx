import { useEffect, useRef, useState } from "react";
import Button from "@cloudscape-design/components/button";
import { periods, type Period } from "../home/summary";
import { Loading } from "../src/states";
import type { WorkSource } from "../work/contracts";
import type { CandidateInterval, CandidateReport } from "./report";

type Scope = Pick<CandidateReport["context"], "memberId" | "connectionId" | "organizationId"> & { userId: string };
type Pending = Pick<CandidateInterval, "start" | "end"> & { projectId: string; clientId: string };
export type RegistrationStatus = { enabled: false } | { enabled: true; scope: Scope; pending: Pending[] };
type Option = { id: string; name: string; clientId: string; clientName: string; confirmation: string };
type Review = { scope: Scope; state: "available" | "pending" | "confirmed" | "needsReview"; options: Option[];
  candidate?: Pick<CandidateInterval, "workspaces" | "projectId" | "allocated"> };
const base = "/v1/registration";

function sameIdentity(a: Scope, b: Omit<Scope, "userId">) {
  return a.memberId === b.memberId && a.connectionId === b.connectionId && a.organizationId === b.organizationId;
}

async function read<T>(url: string, signal: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal, cache: "no-store", redirect: "error" });
  if (!res.ok) throw new Error();
  return res.json();
}

export function useRegistration(report: CandidateReport | null) {
  const [snapshot, setSnapshot] = useState<{ report: CandidateReport; data: RegistrationStatus | null }>();
  useEffect(() => {
    if (!report) return;
    const controller = new AbortController();
    void read<RegistrationStatus>(base, controller.signal).then(data => {
      if (!controller.signal.aborted) setSnapshot({ report, data: !data.enabled || sameIdentity(data.scope, report.context) ? data : null });
    }).catch(() => { if (!controller.signal.aborted) setSnapshot({ report, data: null }); });
    return () => controller.abort();
  }, [report]);
  return snapshot?.report === report ? snapshot?.data : undefined;
}

/** The names of the directory the page has already read. Each falls back to the ID it was asked for. */
export type Names = Pick<WorkSource, "projectName" | "clientName">;

/** Unconfirmed registrations push down what follows, so it waits until they are known. */
export function RegistrationCheck({ report, status }: { report: CandidateReport | null; status?: RegistrationStatus | null }) {
  return report && status === undefined ? <Loading>時間登録の状態を確認中</Loading> : null;
}

export function PendingRegistrations({ status, timeZone, names }: { status?: RegistrationStatus | null; timeZone: string; names: Names }) {
  if (!status?.enabled || !status.pending.length) return null;
  const date = new Intl.DateTimeFormat("ja-JP", { timeZone, dateStyle: "short", timeStyle: "medium", hour12: false });
  return <section><h3>結果を確認できていない時間登録</h3><ul>
    {status.pending.map(row => <li key={row.start}>{date.format(new Date(row.start))} 〜 {date.format(new Date(row.end))}
      {" · "}{names.clientName?.(row.clientId) ?? row.clientId} · {names.projectName(row.projectId)}（保留・再送停止）</li>)}
  </ul></section>;
}

export function Registration({ period, row, report, status, refresh, settled }: {
  period: Period; row: CandidateInterval; report: CandidateReport; status: Extract<RegistrationStatus, { enabled: true }>;
  refresh: () => void; settled: (message: string) => void;
}) {
  const { start, end, projectId, workspaces, allocated } = row;
  const shown = JSON.stringify([workspaces, projectId, allocated]);
  const [review, setReview] = useState<Review>();
  const [choice, setChoice] = useState("");
  const [message, setMessage] = useState("");
  const submitted = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    void read<Review>(base + "/review?" + new URLSearchParams({ period, start, end }), controller.signal).then(data => {
      if (controller.signal.aborted) return;
      if (!sameIdentity(data.scope, status.scope) || data.scope.userId !== status.scope.userId) throw new Error();
      // The list was read earlier. What it shows must be what the owner confirms now.
      const { candidate } = data;
      if (candidate && JSON.stringify([candidate.workspaces, candidate.projectId, candidate.allocated]) !== shown) {
        setMessage("候補の作業場所か案件が変わりました。最新の状態を確認してください。");
        return;
      }
      setReview(data);
      // The owner's choice for the workspace comes first. It is still shown, and confirmed like any other.
      setChoice(data.options.find(option => option.id === projectId)?.confirmation ?? "");
    }).catch(() => { if (!controller.signal.aborted) setMessage("登録対象を再取得してください。"); });
    return () => controller.abort();
  }, [status, period, start, end, projectId, shown]);
  async function confirm() {
    if (submitted.current || !choice) return;
    submitted.current = true;
    setMessage("登録結果を確認中");
    try {
      const response = await fetch(base + "/confirm", { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ period, start, end, confirmation: choice }) });
      if (response.status === 409) {
        const refused = (await response.json().catch(() => null))?.state === "refused";
        // A refusal created nothing upstream, so the owner may choose again.
        if (refused) submitted.current = false;
        setMessage(refused ? "登録先が受け付けませんでした。何も登録されていません。接続を確認してから、もう一度選んでください。"
          : "候補または所属が更新されました。最新の状態を確認してください。");
        return;
      }
      if (!response.ok) throw new Error();
      const result = await response.json();
      settled(result.state === "confirmed" ? "再取得した登録済み時間を確認しました。" : "結果は保留です。再送を停止しました。");
    } catch { setMessage("登録結果を確認できません。状態を再取得してください。"); }
  }
  const dates = report.periods[period];
  return <section>
    <h3>時間登録の確認</h3>
    <dl className="home-facts">
      <dt>対象期間</dt><dd>{periods[period]} · {dates.startDate} から {dates.endDateExclusive} の前日まで</dd>
      <dt>本人のメンバー</dt><dd>{status.scope.memberId}</dd>
      <dt>組織</dt><dd>{status.scope.organizationId}</dd>
    </dl>
    {review?.state === "available" && review.options.length > 0 && <>
      <label className="work-control">取引先・案件<select value={choice} onChange={event => setChoice(event.target.value)} disabled={submitted.current}>
        <option value="">選択してください</option>
        {review.options.map(o => <option key={o.id} value={o.confirmation}>{o.clientName} · {o.name}</option>)}
      </select></label>
      <p>表示した区間を、この案件の請求対象の実働として登録します。</p>
      <Button disabled={!choice || submitted.current} onClick={confirm}>内容を確認して登録</Button>
    </>}
    {review?.state === "available" && !review.options.length && <p>この区間に所属が確定した案件がありません。</p>}
    {review?.state === "pending" && <p>結果は保留です。再送を停止しました。</p>}
    {review?.state === "needsReview" && <p>以前の登録と現在の記録を照合してください。この区間の再送を停止しました。</p>}
    {review?.state === "confirmed" && <p>登録済みです。</p>}
    {message && <p role="status">{message}</p>}
    {message && <Button onClick={refresh}>状態を再取得</Button>}
  </section>;
}
