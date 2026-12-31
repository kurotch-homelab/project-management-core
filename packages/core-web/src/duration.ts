/** An estimate, rounded to the minute. A difference that rounds to nothing is still named. */
export function estimate(seconds: number): string {
  if (seconds !== 0 && Math.abs(seconds) < 30) return "1分未満";
  return "約" + duration(Math.round(seconds / 60) * 60);
}

export function duration(seconds: number): string {
  if (seconds < 0) return `−${duration(-seconds)}`;
  if (seconds === 0) return "0h";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const remainder = seconds % 60;
  return [hours && `${hours}h`, minutes && `${minutes}分`, remainder && `${remainder}秒`].filter(Boolean).join("");
}
