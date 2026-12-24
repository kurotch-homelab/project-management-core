import { Temporal } from "@js-temporal/polyfill";
import { summaryCalendar, type TimeContext } from "@project-management/domain/time";
import { monthlyContracts, summaryForPeriod, type ContractStore, type SummarySources } from "../summary/service.ts";
import type { MailKind } from "./store.ts";

export function previousPeriod(context: TimeContext, kind: MailKind) {
  const unit = kind === "weekly" ? "week" : "month";
  const start = summaryCalendar(context)[unit].startDate;
  const previousDay = Temporal.PlainDate.from(start).subtract({ days: 1 });
  const asOf = previousDay.toZonedDateTime({ timeZone: context.timeZone, plainTime: "12:00" }).toInstant().toString();
  return summaryCalendar({ ...context, asOf })[unit];
}

function duration(seconds: number | null) {
  if (seconds === null) return "取得できません";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  const remainder = seconds % 60;
  return [hours && hours + "時間", minutes && minutes + "分", remainder && remainder + "秒"].filter(Boolean).join("") || "0秒";
}

type Client = Awaited<ReturnType<typeof monthlyContracts>>["clients"][number];

function clientLine({ clientName, contract, actual, neededToMinimumSeconds, remainingToMaximumSeconds }: Client) {
  const { minimumSeconds, maximumSeconds } = contract;
  const minimum = minimumSeconds === null ? "下限なし" : "下限 " + duration(minimumSeconds);
  const maximum = maximumSeconds === null ? "上限なし" : "上限 " + duration(maximumSeconds);
  let status = "契約内";
  if (actual.seconds === null) status = "判定できません";
  else if (minimumSeconds === null && maximumSeconds === null) status = "契約未設定";
  else if (neededToMinimumSeconds !== null && neededToMinimumSeconds > 0) status = duration(neededToMinimumSeconds) + "不足";
  else if (remainingToMaximumSeconds !== null && remainingToMaximumSeconds < 0) status = duration(-remainingToMaximumSeconds) + "超過";
  return `${clientName}　実績 ${duration(actual.seconds)}（${minimum}・${maximum}）　${status}`;
}

export async function composeSummary(kind: MailKind, sources: SummarySources, contracts: ContractStore) {
  const bounds = previousPeriod(sources.context, kind);
  // Use one retrieval of confirmed records and memberships for the totals and client rows.
  const records = sources.readRecords("summary");
  const snapshot = { ...sources, readRecords: () => records };
  const { actual, candidates, baselineSeconds } = await summaryForPeriod(snapshot, bounds);
  const title = kind === "weekly" ? "週次サマリー" : "月次サマリー";
  const end = Temporal.PlainDate.from(bounds.endDateExclusive).subtract({ days: 1 });
  const subject = `${title}（${bounds.startDate} 〜 ${end}）`;
  const rate = actual.seconds === null ? "取得できません"
    : (100 * actual.seconds / baselineSeconds).toLocaleString("ja-JP", { maximumFractionDigits: 1 }) + "%";
  const lines = [
    subject, `登録済みの請求可能時間　${duration(actual.seconds)}`,
    "未登録の候補時間　" + (candidates.status === "unconnected" ? "未接続" : duration(candidates.seconds)),
    `稼働率　${rate}（基準 ${duration(baselineSeconds)}）`,
  ];
  if (kind === "monthly") {
    const { clients } = await monthlyContracts(snapshot, contracts, bounds.startDate.slice(0, 7));
    lines.push("取引先別の実績と契約判定", ...(clients.length ? clients.map(clientLine) : ["取引先はありません。"]));
  }
  return { kind, startDate: bounds.startDate, endDateExclusive: bounds.endDateExclusive, subject, text: lines.join("\n") };
}
