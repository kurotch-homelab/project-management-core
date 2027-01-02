import type { ReportGeneration, ReportJob, ReportProvider } from "@project-management/core-server";

export const providerNames: Record<ReportProvider, string> = { claude: "Claude Code", codex: "Codex" };

const reasons: Record<string, string> = {
  notInstalled: "端末に Claude Code も Codex も見つかりません",
  notSignedIn: "端末の Claude Code か Codex にログインしていません",
  limitReached: "Claude Code か Codex の利用上限に達しました",
  timeout: "時間内に書き終わりませんでした",
  failed: "文章を作れませんでした",
  invalidOutput: "Claude Code か Codex の返した文章を読み取れませんでした",
  finishFailed: "文章を報告書の形に仕上げられませんでした",
  interrupted: "端末との通信が途切れました",
  changed: "途中で割り当て、素材、時間記録のどれかが変わりました",
  rewriteLimit: "割り当て、素材、時間記録の変更が続いたため、10回で止めました",
  sourceUnavailable: "時間記録サービスを読み取れません",
  extensionFailed: "報告書の拡張機能が正しく動きません。拡張機能の導入元に確認してください",
  extensionReadFailed: "報告書の拡張機能が素材を読み取れません",
  serverUnavailable: "サーバーの処理が途中で止まりました",
  connectionChanged: "別の組織を選んでいます",
  noMaterials: "この期間に使える素材がありません",
  superseded: "先に別の下書きができたため、使いませんでした",
  expired: "7日のあいだ、作れる端末がありませんでした",
  cancelled: "取り消しました",
};

/** It still goes on by itself, so it is worth another look soon. */
export const changing = (job: ReportJob) => job.state === "pending" && !job.halted;

export const reasonText = (reason: string | null) => reason && (reasons[reason] ?? reasons.failed);

/** One line for the state of a job. Jobs without a device keep the plain labels. */
export function jobLabel({ state, generation, reason: failure, retry, halted }: ReportJob, devices: ReadonlyMap<number, string>): { type: "in-progress" | "pending" | "success" | "error" | "stopped"; text: string } {
  if (state === "completed") return { type: "success", text: "完了" };
  if (state === "denied") return { type: "stopped", text: "利用許可が変更されました" };
  if (state === "failed") {
    const reason = reasonText(generation?.reason ?? failure ?? null);
    const quiet = generation?.reason === "cancelled" || generation?.reason === "superseded";
    return quiet ? { type: "stopped", text: reason! } : { type: "error", text: reason ? "作成に失敗しました：" + reason : "作成に失敗しました" };
  }
  if (halted) return { type: "error", text: `止まっています：${reasonText(halted)}。拡張機能を更新すると再開します` };
  const again = retry && `。${new Date(retry.at).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })}ごろに再試行します`;
  if (!generation && retry) return { type: "pending", text: `待っています：${reasonText(retry.reason)}${again}` };
  if (!generation) return { type: "in-progress", text: "処理中" };
  const { progress, device, provider, reason } = generation;
  if (progress === "generating") return { type: "in-progress", text: `${device !== null && devices.has(device) ? devices.get(device) + " " : "端末"}で文章を作成中${provider ? `（${providerNames[provider]}）` : ""}` };
  if (progress === "preparing") return { type: "in-progress", text: "素材を準備中" };
  if (progress === "checking") return { type: "in-progress", text: "割り当てを確認中" };
  return { type: "pending", text: "端末を待っています" + (reason ? `（${reasonText(reason)}）` : "") + (again ?? "") };
}

export function sourceText({ sources, steps }: ReportGeneration) {
  if (!sources) return null;
  return [`素材 ${sources.materials} 件`, sources.entries && `時間記録の説明 ${sources.entries} 件`, sources.reports && `日報 ${sources.reports} 件`,
    sources.omitted && `長さの都合で省いた報告 ${sources.omitted} 件`, steps && `途中の要約 ${steps} 件`].filter(Boolean).join("、");
}

export const unusedReasons = { unassigned: "案件の割り当てがない", excluded: "仕事に数えない設定", unconfirmed: "その日の取引先が未確定" } as const;
