// Helpers for trusted, local extension adapters that keep their own records beside the core's.
export { extensionScopeKey, extensionView } from "./registry.ts";
export { readReview } from "../reports/review.ts";
export { reportBasisState } from "../reports/standing.ts";
export type { BasisState } from "../reports/standing.ts";
export type { ReportReview, ReportRevision } from "../reports/review.ts";
