interface ClientMonth {
  clientId: string;
  month: string;
}

export interface MonthlyContract extends ClientMonth {
  minimumSeconds: number | null;
  maximumSeconds: number | null;
}

type MissingForecast =
  | { status: "preparing"; seconds: null; reason?: "membershipHistory" }
  | { status: "unavailable" | "pastMonth"; seconds: null };

export interface MonthlyTotals extends ClientMonth {
  /** Registered billable work for this member and client. Null means retrieval failed. */
  actualSeconds: number | null;
  forecast: { status: "available"; seconds: number } | MissingForecast;
}

type ForecastAssessment =
  | { status: "belowMinimum" | "aboveMaximum"; seconds: number; differenceSeconds: number }
  | { status: "within" | "noLimits"; seconds: number; differenceSeconds: 0 }
  | (MissingForecast & { differenceSeconds: null });

function checkSeconds(seconds: number | null) {
  if (seconds !== null && (!Number.isSafeInteger(seconds) || seconds < 0)) {
    throw new RangeError("Expected a non-negative integer number of seconds");
  }
}

function assessForecast(
  { minimumSeconds, maximumSeconds }: MonthlyContract,
  forecast: MonthlyTotals["forecast"],
): ForecastAssessment {
  if (forecast.status !== "available") {
    return { ...forecast, differenceSeconds: null };
  }
  const { seconds } = forecast;
  if (minimumSeconds !== null && seconds < minimumSeconds) {
    return { status: "belowMinimum", seconds, differenceSeconds: minimumSeconds - seconds };
  }
  if (maximumSeconds !== null && seconds > maximumSeconds) {
    return { status: "aboveMaximum", seconds, differenceSeconds: seconds - maximumSeconds };
  }
  const status = minimumSeconds === null && maximumSeconds === null ? "noLimits" : "within";
  return { status, seconds, differenceSeconds: 0 };
}

export function evaluateMonthlyContract(contract: MonthlyContract, totals: MonthlyTotals) {
  if (contract.clientId !== totals.clientId || contract.month !== totals.month) {
    throw new RangeError("Contract and totals must belong to the same client and month");
  }
  const { minimumSeconds, maximumSeconds } = contract;
  const { actualSeconds } = totals;
  checkSeconds(minimumSeconds);
  checkSeconds(maximumSeconds);
  checkSeconds(actualSeconds);
  checkSeconds(totals.forecast.seconds);
  if (minimumSeconds !== null && maximumSeconds !== null && minimumSeconds > maximumSeconds) {
    throw new RangeError("The minimum must not exceed the maximum");
  }
  if (actualSeconds === null) {
    return {
      neededToMinimumSeconds: null,
      remainingToMaximumSeconds: null,
      forecast: { status: "unavailable", seconds: null, differenceSeconds: null } as const,
    };
  }
  return {
    neededToMinimumSeconds: minimumSeconds === null ? null : Math.max(0, minimumSeconds - actualSeconds),
    remainingToMaximumSeconds: maximumSeconds === null ? null : maximumSeconds - actualSeconds,
    forecast: assessForecast(contract, totals.forecast),
  };
}
