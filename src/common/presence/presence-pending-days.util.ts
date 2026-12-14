import { resolveDaySchedule, workingDatesBetween } from '../../attendance/attendance.utils';
import { normalizeDate } from '../utils/calendar-day.util';
import { schoolDayHasEnded, schoolNow, worksOn } from './presence-calendar.util';
import { PresencePersonType, PresenceSettings } from './presence-types';

/**
 * Unexplained absence days still waiting for an excuse, for teachers and staff
 * alike: lookback window, floor from first check-in and person start date,
 * today excluded until the person's day ends, and working days with an
 * attendance record, excuse, or (for teachers) planned absence removed.
 *
 * The services keep what is theirs: how they read school settings (teacher
 * treats missing settings as disabled; staff throws 403/404), how they resolve
 * a staff member's own schedule, and how they query records and excuses.
 */

export interface PendingDaysSettings extends PresenceSettings {
  teacherCheckInEnabled?: boolean;
  staffCheckInEnabled?: boolean;
}

export interface PendingDaysPerson {
  hireDate?: Date | string | null;
  createdAt?: Date | string | null;
  workDays?: string[] | null;
}

export interface PendingDaysContext {
  person: PendingDaysPerson | null;
  firstRecordDate: Date | string | null | undefined;
  /** Staff resolves a person-specific schedule from school settings; teachers use school settings. */
  scheduleSettings?: PendingDaysSettings;
}

export interface PendingDaysRangeData {
  presentDates: readonly (Date | string)[];
  excuseDates: readonly (Date | string)[];
  plannedDates?: ReadonlySet<string>;
}

export interface PendingDaysQuery {
  personType: PresencePersonType;
  settings: PendingDaysSettings | null | undefined;
  days: number;
  nowAt: Date;
  loadContext: () => Promise<PendingDaysContext>;
  loadRange: (start: Date, end: Date) => Promise<PendingDaysRangeData>;
}

export interface PendingDayEntry {
  date: string;
}

export interface PendingDaysResult {
  status: true;
  message: string;
  data: PendingDayEntry[];
}

interface PendingDaysProfile {
  enabled(settings: PendingDaysSettings): boolean;
  disabledMessage: string;
  floorDate(person: PendingDaysPerson | null | undefined): Date | string | null | undefined;
  filterWorkingDays(dates: Date[], person: PendingDaysPerson | null | undefined): Date[];
  stopOnEmptyWorkingDays: boolean;
}

const PENDING_DAYS_PROFILES: Record<PresencePersonType, PendingDaysProfile> = {
  teacher: {
    enabled: (settings) => settings.teacherCheckInEnabled === true,
    disabledMessage: 'تسجيل حضور المعلمين غير مفعّل في المدرسة',
    floorDate: (person) => person?.hireDate,
    filterWorkingDays: (dates, person) => dates.filter((d) => worksOn(person?.workDays, d)),
    stopOnEmptyWorkingDays: true,
  },
  staff: {
    enabled: (settings) => settings.staffCheckInEnabled === true,
    disabledMessage: 'تسجيل حضور الموظفين غير مفعّل في المدرسة',
    floorDate: (person) => person?.createdAt,
    filterWorkingDays: (dates) => dates,
    stopOnEmptyWorkingDays: false,
  },
};

const pendingDateLabel = (date: Date | string): string =>
  normalizeDate(date).toISOString().slice(0, 10);

/** Working days in the lookback window with no check-in, excuse, or (for teachers) planned absence. */
export async function findPendingAbsenceDays(
  query: PendingDaysQuery,
): Promise<PendingDaysResult> {
  const profile = PENDING_DAYS_PROFILES[query.personType];
  if (!query.settings || !profile.enabled(query.settings)) {
    return { status: true, message: profile.disabledMessage, data: [] };
  }

  const settings = query.settings;
  const now = schoolNow(settings.timezone, query.nowAt);
  const today = now.date;

  const { person, firstRecordDate, scheduleSettings } = await query.loadContext();
  if (!firstRecordDate) {
    return { status: true, message: 'لا توجد أيام غياب', data: [] };
  }

  const from = new Date(today);
  from.setUTCDate(from.getUTCDate() - (query.days - 1));
  const floors = [from, normalizeDate(firstRecordDate)];
  const personFloor = profile.floorDate(person);
  if (personFloor) floors.push(normalizeDate(personFloor));
  const start = new Date(Math.max(...floors.map((d) => d.getTime())));

  const schedule = scheduleSettings ?? settings;
  const todaySchedule = resolveDaySchedule(schedule, today);
  const todayEnded = schoolDayHasEnded(todaySchedule.endTime, now.minutes);
  const end = new Date(today);
  if (!todayEnded) end.setUTCDate(end.getUTCDate() - 1);

  if (start > end) {
    return { status: true, message: 'لا توجد أيام غياب', data: [] };
  }

  const workingDays = profile.filterWorkingDays(
    workingDatesBetween(schedule, start, end),
    person,
  );
  if (profile.stopOnEmptyWorkingDays && workingDays.length === 0) {
    return { status: true, message: 'لا توجد أيام غياب', data: [] };
  }

  const { presentDates, excuseDates, plannedDates } = await query.loadRange(start, end);
  const seen = new Set<string>([
    ...presentDates.map((d) => pendingDateLabel(d)),
    ...excuseDates.map((d) => pendingDateLabel(d)),
    ...(plannedDates ?? []),
  ]);

  const data = workingDays
    .map((d) => pendingDateLabel(d))
    .filter((label) => !seen.has(label))
    // Newest first: the day the person is most likely answering for.
    .sort((a, b) => b.localeCompare(a))
    .map((date) => ({ date }));

  return { status: true, message: 'أيام غياب بلا عذر', data };
}
