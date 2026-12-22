// Business rules (re-attempt window, Sundays) are defined in IST, regardless of server timezone.
// IST is a fixed UTC+05:30 with no daylight saving, so a constant offset is exact.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** "YYYY-MM-DD" of the IST calendar day `offsetDays` after the IST day containing `at`. */
export function istDate(at: number, offsetDays = 0): string {
  return new Date(at + IST_OFFSET_MS + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

/** Day of week in IST for an IST "YYYY-MM-DD" date: 0 = Sunday ... 6 = Saturday. */
export function dayOfWeek(isoDate: string): number {
  return new Date(`${isoDate}T00:00:00Z`).getUTCDay();
}

/** Whole IST days from `fromDate` to `toDate` (both "YYYY-MM-DD"). */
export function daysBetween(fromDate: string, toDate: string): number {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / DAY_MS);
}
