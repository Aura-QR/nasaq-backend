/**
 * Who carries far more cover than everyone else.
 *
 * Shared by the cover report (`overloaded`) and the cover board (`load.heavy`)
 * so the two can never disagree about the same teacher.
 *
 * Flagged against what everybody ELSE is carrying, not against an average
 * that includes them. A teacher taking most of the cover drags the average up
 * towards their own figure and hides behind it: with two carriers on three and
 * one, the average is two and nobody clears twice it, even though one of them
 * is doing three quarters of the work. Comparing against the others makes the
 * lopsidedness visible.
 *
 * The floor of three keeps it from firing on the one-versus-two weeks that are
 * not yet a pattern.
 *
 * @param counts cover taken per person; anyone below one is ignored.
 * @returns the ids of the people who are overloaded.
 */
export function overloadedCarriers(
  counts: Iterable<[string, number]>,
): Set<string> {
  const carriers = [...counts].filter(([, n]) => n >= 1);
  const total = carriers.reduce((sum, [, n]) => sum + n, 0);
  const heavy = new Set<string>();

  for (const [id, n] of carriers) {
    if (n < 3) continue;
    const others = carriers.length - 1;
    const othersAverage = others === 0 ? 0 : (total - n) / others;
    if (n >= othersAverage * 2) heavy.add(id);
  }
  return heavy;
}

/** Sunday 00:00 UTC of the school week holding `date` (a day start). */
export function weekStart(date: Date): Date {
  const start = new Date(date);
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - start.getUTCDay());
  return start;
}

/** What a possible substitute already carries, shown next to their name. */
export interface SubstituteLoad {
  /** Own lectures on this weekday; null for an administrator (no timetable). */
  periodsToday: number | null;
  /** Own lectures in the current term's week («النصاب»); null for an administrator. */
  weeklyPeriods: number | null;
  coversToday: number;
  /** Sunday to Saturday of the week holding the board's date. */
  coversThisWeek: number;
  coversThisTerm: number;
  /** Busy in the slot before; null for an administrator. */
  busyBefore: boolean | null;
  /** Busy in the slot after; null for an administrator. */
  busyAfter: boolean | null;
  heavy: boolean;
}
