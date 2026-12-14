import { workingDatesBetween } from '../../attendance/attendance.utils';
import { normalizeDate } from '../utils/calendar-day.util';
import {
  countableDay,
  dayLabel,
  schoolNow,
  weekdayOf,
} from './presence-calendar.util';
import {
  PresenceAbsenceOptions,
  PresenceDate,
  PresencePeriod,
  PresencePersonType,
  PresenceSettings,
  PresenceSummaryRow,
} from './presence-types';

/** Both reports count ended working days only; teachers still ignore empty present dates. */
const REPORT_PROFILES = {
  teacher: { endedDaysOnly: true, ignoreEmptyDates: true },
  staff: { endedDaysOnly: true, ignoreEmptyDates: false },
} as const;

export function buildPresencePeriod(
  personType: PresencePersonType,
  settings: PresenceSettings,
  from: Date,
  to: Date,
  options: { now?: Date } = {},
): PresencePeriod {
  const now = options.now ?? new Date();
  const clock = schoolNow(settings?.timezone, now);
  const isCountable = countableDay(settings, now);
  const scheduledDates = workingDatesBetween(settings, from, to);
  const workingDates = scheduledDates.filter((d) => isCountable(dayLabel(d)));
  const notYetCounted = new Set(
    scheduledDates.filter((d) => !isCountable(dayLabel(d))).map(dayLabel),
  );
  return {
    personType,
    from,
    to,
    workingDates,
    workingDays: workingDates.length,
    notYetCounted,
    todayInProgress: notYetCounted.has(clock.label),
    now,
  };
}

/** Staff schedules are resolved by their existing adapter, including holidays and ended-day cutoff. */
export function presenceDatesFor(
  period: PresencePeriod,
  ownSettings?: PresenceSettings,
): Date[] {
  if (!ownSettings) return period.workingDates;
  const isCountable = countableDay(ownSettings, period.now);
  return workingDatesBetween(ownSettings, period.from, period.to).filter((d) =>
    isCountable(dayLabel(d)),
  );
}

/** Scheduled days in a personal schedule that have not ended yet as of `period.now`. */
export function presenceNotYetCountedFor(
  period: PresencePeriod,
  ownSettings?: PresenceSettings,
): ReadonlySet<string> {
  if (!ownSettings) return period.notYetCounted;
  const isCountable = countableDay(ownSettings, period.now);
  return new Set(
    workingDatesBetween(ownSettings, period.from, period.to)
      .filter((d) => !isCountable(dayLabel(d)))
      .map(dayLabel),
  );
}

export function presenceDateLabel(
  personType: PresencePersonType,
  date: PresenceDate,
): string {
  return personType === 'staff'
    ? normalizeDate(date).toISOString().slice(0, 10)
    : dayLabel(new Date(date));
}

/** Teachers discard empty date values; staff retains its original normalization. */
export function presentDayLabels(
  personType: PresencePersonType,
  dates?: readonly PresenceDate[],
): Set<string> {
  const values = REPORT_PROFILES[personType].ignoreEmptyDates
    ? (dates ?? []).filter(Boolean)
    : (dates ?? []);
  return new Set(values.map((date) => presenceDateLabel(personType, date)));
}

/**
 * Shared absence maths, with the existing person-specific counting policy.
 * Snapshot totals and the explicit missing-date list can disagree on legacy
 * records; preserving both is part of the current API contract.
 */
export function presenceAbsences(
  period: PresencePeriod,
  row: PresenceSummaryRow,
  options: PresenceAbsenceOptions = {},
) {
  const present = presentDayLabels(period.personType, row.presentDates);
  const dates = options.expectedDates ?? period.workingDates;
  const expected = options.workDays
    ? dates.filter((d) => options.workDays.includes(weekdayOf(d)))
    : dates;
  const accepted = options.excusedDates ?? new Set<string>();
  const label = (date: Date) => presenceDateLabel(period.personType, date);
  const absentDates = expected
    .filter((d) => !present.has(label(d)))
    .map((d) => ({ date: label(d), excused: accepted.has(label(d)) }));

  let attended = row.daysPresentOnWorkingDays ?? 0;
  if (REPORT_PROFILES[period.personType].endedDaysOnly) {
    const uncounted = options.notYetCounted ?? period.notYetCounted;
    const notYetCounted = [...present].filter((key) => uncounted.has(key)).length;
    attended = Math.max(0, attended - notYetCounted);
  }
  const daysAbsent =
    period.personType === 'teacher' && options.workDays
      ? absentDates.length
      : Math.max(0, expected.length - attended);
  return {
    present,
    expected,
    workingDays: expected.length,
    daysAbsent,
    absentDates,
  };
}
