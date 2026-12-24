import type { ClientWork } from "./contracts";
import { duration } from "../src/duration";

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
