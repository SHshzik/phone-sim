const MILLISECONDS_PER_DAY = 86_400_000;
const DAYS_PER_GREGORIAN_CYCLE = 146_097;

export function isStoryStartDate(value: string): boolean {
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.getUTCFullYear() > 0 &&
    date.toISOString().slice(0, 10) === value;
}

export function formatStoryDay(startDate: string | undefined, day: number, locale = "ru"): string {
  if (startDate === undefined) return `${locale.startsWith("ru") ? "День" : "Day"} ${day}`;

  const offset = day - 1;
  // Whole Gregorian cycles preserve month and day and keep even large jumps in Date's range.
  const cycles = Math.floor(offset / DAYS_PER_GREGORIAN_CYCLE);
  const start = Date.parse(startDate + "T00:00:00Z");
  const date = new Date(start + (offset % DAYS_PER_GREGORIAN_CYCLE) * MILLISECONDS_PER_DAY);
  const formatter = new Intl.DateTimeFormat(locale, {
    calendar: "gregory", timeZone: "UTC", year: "numeric", month: "2-digit", day: "2-digit",
  });
  const year = date.getUTCFullYear() + cycles * 400;
  const yearLabel = new Intl.NumberFormat(locale, {
    useGrouping: false, minimumIntegerDigits: 4,
  }).format(year);
  return formatter.formatToParts(date).map((part) => part.type === "year" ? yearLabel : part.value).join("");
}
