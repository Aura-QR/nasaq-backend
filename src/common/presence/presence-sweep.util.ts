import { resolveDaySchedule } from '../../attendance/attendance.utils';
import type { NotificationType } from '../../notifications/schemas/notification.schema';
import { tenantLocalStorage } from '../../tenancy/tenant-storage';
import { dayLabel, schoolDayHasEnded, schoolNow, worksOn } from './presence-calendar.util';
import { PresencePersonType, PresenceSettings } from './presence-types';

/**
 * End-of-day absence sweep, for teachers and staff alike: check whether
 * self check-in is enabled, wait until 30 minutes after the relevant day ends,
 * skip anyone present, excused, already noticed, never checked in, or not yet
 * hired/created, claim the notice once per person per day, and notify them.
 *
 * The services keep what is theirs: how they load active schools, how they
 * query their people, records, excuses, notices and (for teachers) planned
 * leaves, how a staff member's own schedule is resolved, and teacher-only
 * absence-limit alerts.
 */

/** Minutes after the day ends before anyone is asked why they are away. */
export const ABSENCE_SWEEP_MARGIN_MINUTES = 30;

export interface SweepSettings extends PresenceSettings {
  teacherCheckInEnabled?: boolean;
  staffCheckInEnabled?: boolean;
}

export interface SweepSchoolDoc {
  _id: unknown;
  settings?: SweepSettings | null;
}

export interface SweepPerson {
  _id: unknown;
  name?: string;
  workDays?: string[] | null;
  hireDate?: Date | string | null;
  createdAt?: Date | string | null;
  workSchedule?: PresenceSettings['workSchedule'];
}

export interface SweepNoticeInput {
  recipientId: unknown;
  type: NotificationType;
  title: string;
  body: string;
  data: { date: string };
}

export interface SweepDayData<P extends SweepPerson> {
  people: P[];
  skipIds: ReadonlySet<string>;
}

export interface SweepSchoolOptions<P extends SweepPerson> {
  personType: PresencePersonType;
  school: SweepSchoolDoc | null | undefined;
  now: Date;
  scheduleFor?: (settings: SweepSettings, person: P) => PresenceSettings;
  loadDayData: (schoolId: string, date: Date) => Promise<SweepDayData<P>>;
  loadEverRecorded: (candidateIds: unknown[]) => Promise<ReadonlySet<string>>;
  claimNotice: (personId: unknown, date: Date) => Promise<unknown>;
  notify: (input: SweepNoticeInput) => Promise<void>;
  onNoticeClaimed?: (person: P, date: Date, schoolId: string) => Promise<void>;
  logNotifyError: (personId: unknown, label: string, error: unknown) => void;
  logSent: (message: string) => void;
}

interface SweepProfile {
  enabled(settings: SweepSettings): boolean;
  schoolWideEndCheck: boolean;
  notificationType: NotificationType;
  startDate(person: SweepPerson): Date | string | null | undefined;
  personWorks(person: SweepPerson, date: Date): boolean;
  sentSummary(sent: number, label: string): string;
}

const SWEEP_PROFILES: Record<PresencePersonType, SweepProfile> = {
  teacher: {
    enabled: (settings) => settings.teacherCheckInEnabled === true,
    schoolWideEndCheck: true,
    notificationType: 'teacher_absence_excuse_required',
    startDate: (person) => person.hireDate,
    personWorks: (person, date) => worksOn(person.workDays, date),
    sentSummary: (sent, label) => `Asked ${sent} teacher(s) about ${label}`,
  },
  staff: {
    enabled: (settings) => settings.staffCheckInEnabled === true,
    schoolWideEndCheck: false,
    notificationType: 'staff_absence_excuse_required',
    startDate: (person) => person.createdAt,
    personWorks: () => true,
    sentSummary: (sent, label) => `Asked ${sent} staff member(s) about ${label}`,
  },
};

const isDuplicateKeyError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === 11000;

/** Sweep every active school, isolating failures so one bad school does not block others. */
export async function runSchoolSweep<S extends SweepSchoolDoc>(options: {
  loadSchools: () => Promise<S[]>;
  sweepSchool: (school: S) => Promise<number>;
  logSchoolError: (schoolId: unknown, error: unknown) => void;
}): Promise<void> {
  const schools = await options.loadSchools();
  for (const school of schools) {
    try {
      await options.sweepSchool(school);
    } catch (error) {
      options.logSchoolError(school._id, error);
    }
  }
}

/** Sweep one school for absent people and return how many notices were sent. */
export async function sweepSchoolAbsenceNotices<P extends SweepPerson>(
  options: SweepSchoolOptions<P>,
): Promise<number> {
  const profile = SWEEP_PROFILES[options.personType];
  const settings: SweepSettings = options.school?.settings ?? {};
  if (!profile.enabled(settings)) return 0;

  const clock = schoolNow(settings.timezone, options.now);
  if (profile.schoolWideEndCheck) {
    const day = resolveDaySchedule(settings, clock.date);
    if (!day.isWorkingDay) return 0;
    if (!schoolDayHasEnded(day.endTime, clock.minutes, ABSENCE_SWEEP_MARGIN_MINUTES)) {
      return 0;
    }
  }

  const schoolId = String(options.school?._id);
  return tenantLocalStorage.run({ schoolId, isAdminContext: false }, async () => {
    const { people, skipIds } = await options.loadDayData(schoolId, clock.date);

    const duePeople = profile.schoolWideEndCheck
      ? people
      : people.filter((person) => {
          const schedule = options.scheduleFor
            ? options.scheduleFor(settings, person)
            : settings;
          const day = resolveDaySchedule(schedule, clock.date);
          return (
            day.isWorkingDay &&
            schoolDayHasEnded(day.endTime, clock.minutes, ABSENCE_SWEEP_MARGIN_MINUTES)
          );
        });
    if (duePeople.length === 0) return 0;

    const endOfDay = new Date(clock.date.getTime() + 86_399_999);
    const candidates = duePeople.filter((person) => {
      if (skipIds.has(String(person._id))) return false;
      if (!profile.personWorks(person, clock.date)) return false;
      const started = profile.startDate(person);
      return !started || new Date(started) <= endOfDay;
    });
    if (candidates.length === 0) return 0;

    const everRecorded = await options.loadEverRecorded(candidates.map((p) => p._id));
    let sent = 0;
    const label = dayLabel(clock.date);

    for (const person of candidates) {
      if (!everRecorded.has(String(person._id))) continue;

      // Claim the day first. Only the attempt that wins the insert sends,
      // so a restart or an overlapping run cannot push twice.
      try {
        await options.claimNotice(person._id, clock.date);
      } catch (error) {
        if (isDuplicateKeyError(error)) continue;
        throw error;
      }

      try {
        await options.notify({
          recipientId: person._id,
          type: profile.notificationType,
          title: 'لم يُسجَّل حضورك اليوم',
          body: `${label} — إن كنت غائبًا فبيّن السبب، وإن كنت حاضرًا فأبلغ الإدارة.`,
          data: { date: label },
        });
        sent++;
      } catch (error) {
        options.logNotifyError(person._id, label, error);
      }

      await options.onNoticeClaimed?.(person, clock.date, schoolId);
    }

    if (sent > 0) options.logSent(profile.sentSummary(sent, label));
    return sent;
  });
}
