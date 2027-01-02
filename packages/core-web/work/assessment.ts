import type { ClientWork } from "./contracts";
import { duration } from "../src/duration.ts";

export function isUndetermined({ forecast }: ClientWork) {
  return forecast.status === "preparing" || forecast.status === "unavailable";
}

export function adjustmentFilter(clients: ClientWork[]) {
  const visible = clients.filter((client) => isUndetermined(client)
    || client.forecast.status === "belowMinimum" || client.forecast.status === "aboveMaximum");
  const undetermined = visible.filter(isUndetermined).length;
  return { visible, undetermined, adjustments: visible.length - undetermined };
}

export function assessmentLabel(forecast: ClientWork["forecast"]) {
  switch (forecast.status) {
    case "belowMinimum": return `${duration(forecast.differenceSeconds)}不足見込み`;
    case "aboveMaximum": return `${duration(forecast.differenceSeconds)}超過見込み`;
    case "within": return "契約内";
    case "noLimits": return "上下限なし";
    case "preparing": return "予測準備中";
    case "unavailable": return "取得できません";
    case "pastMonth": return "確定実績";
  }
}

export function forecastGuidance(client: ClientWork) {
  if (client.forecast.status === "unavailable") {
    return "予測に使う実績を取得できません。接続設定を確認して再試行してください。";
  }
  if (client.forecast.status !== "preparing") {
    if (client.forecast.status === "pastMonth") return null;
    const days = client.projectForecasts?.flatMap(row => row.historyDays ?? []) ?? [];
    return days.length ? `履歴がまだ${Math.min(...days)}日分の案件があります。見込みは実際より少ないことがあります。` : null;
  }
  if (client.forecast.reason === "membershipHistory") {
    return "履歴のある案件で、現在または今後の所属に使える実績がありません。「案件の所属」で取引先と適用日を確認してください。";
  }
  if (client.projectForecasts?.length === 0) return "所属が確定した案件がありません。「案件の所属」で取引先と適用日を確認してください。";
  // Only the current month has forecasts of its projects.
  if (!client.projectForecasts) return "見込みは、対象の月になり、前日までの記録がそろうと表示します。";
  return "予測に使える履歴がまだありません。請求対象の記録と適用日を確認し、日が変わってから再取得してください。";
}
