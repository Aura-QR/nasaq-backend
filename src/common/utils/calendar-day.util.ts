/**
 * Calendar days the way the database keeps them: a date at UTC midnight, keyed
 * `YYYY-MM-DD`.
 *
 * These read the UTC calendar. For a stored day, which is already UTC
 * midnight, that is the day itself. For an instant, such as `new Date()` or
 * `createdAt`, it is the UTC day, and between 00:00 and 03:00 Riyadh that is
 * still yesterday at the school. "What day is it at the school" is
 * `todayAtSchool` / `schoolDayKey` in school-date.util.ts.
 */

/** `YYYY-MM-DD` of a date, read in UTC. Throws a RangeError for an invalid date. */
export const dayKey = (d: Date | string): string => new Date(d).toISOString().slice(0, 10);

/** `YYYY-MM-DD` of a stored date, or null when there is none or it is not a date. */
export function dayKeyOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : dayKey(date);
}

/**
 * The UTC midnight that starts a date's UTC day.
 *
 * With no argument, that is the start of *UTC* today, which between 00:00 and
 * 03:00 Riyadh is still yesterday at the school.
 */
export function normalizeDate(dateInput?: string | Date): Date {
  const d = dateInput ? new Date(dateInput) : new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
