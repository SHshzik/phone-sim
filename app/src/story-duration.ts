const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
export const MINIMUM_CHAT_PAUSE = 15;

export function formatChatPause(previousMinutes: number | undefined, sentAtMinutes: number, locale = "ru"): string | undefined {
  if (previousMinutes === undefined) return;
  const elapsed = sentAtMinutes - previousMinutes;
  if (elapsed < MINIMUM_CHAT_PAUSE) return;

  const parts: [unit: string, value: number][] = [
    ["day", Math.floor(elapsed / MINUTES_PER_DAY)],
    ["hour", Math.floor((elapsed % MINUTES_PER_DAY) / MINUTES_PER_HOUR)],
    ["minute", elapsed % MINUTES_PER_HOUR],
  ];
  return parts.filter(([, value]) => value > 0).map(([unit, value]) =>
    new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(value)).join(" ");
}
