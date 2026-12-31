import { estimate } from "../src/duration.ts";
import { assessmentLabel } from "./assessment.ts";
import type { ClientWork } from "./contracts.ts";

/** The judgement uses exact seconds. Its difference is an estimate and reads as one. */
export function forecastLabel(forecast: ClientWork["forecast"]) {
  switch (forecast.status) {
    case "belowMinimum": return `${estimate(forecast.differenceSeconds)}不足見込み`;
    case "aboveMaximum": return `${estimate(forecast.differenceSeconds)}超過見込み`;
    default: return assessmentLabel(forecast);
  }
}
