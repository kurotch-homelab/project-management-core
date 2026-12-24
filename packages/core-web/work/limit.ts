// Whole or decimal hours are convenient to enter. H:MM:SS preserves any integer second on edit.
export function limitInput(seconds: number | null) {
  if (seconds === null) return "";
  const hours = Math.floor(seconds / 3600);
  if (seconds % 3600 === 0) return String(hours);
  const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, "0");
  return `${hours}:${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

export function parseLimit(text: string): number | null | undefined {
  const value = text.trim();
  if (value === "") return null;
  const clock = /^(\d+):([0-5]\d):([0-5]\d)$/.exec(value);
  const decimal = /^(\d+)(?:\.(\d+))?$/.exec(value);
  let seconds: number;
  if (clock) {
    seconds = Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
  } else if (decimal) {
    const fraction = (decimal[2] ?? "").replace(/0+$/, "");
    if (fraction.length > 4) return undefined;
    const fractionSeconds = Number(fraction.padEnd(4, "0")) * 3600 / 10_000;
    if (!Number.isInteger(fractionSeconds)) return undefined;
    seconds = Number(decimal[1]) * 3600 + fractionSeconds;
  } else return undefined;
  return Number.isSafeInteger(seconds) ? seconds : undefined;
}
