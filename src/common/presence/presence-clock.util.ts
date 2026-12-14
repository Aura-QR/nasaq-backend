import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { NotificationType } from '../../notifications/schemas/notification.schema';
import {
  calculateHaversineDistance,
  computeLateMinutes,
  DaySchedule,
  extractClientIp,
} from '../../attendance/attendance.utils';
import { PresencePersonType } from './presence-types';

/**
 * Checking in and out, for teachers and staff alike: whether self check-in is
 * open, whether the person is on site, what a check-in stores about lateness,
 * what a check-out stores about leaving early and time worked, and how a day
 * closed for a استئذان is reopened on return.
 *
 * The services keep what is theirs: which day counts as today, how the
 * person and their record are found, duplicate responses, remote-learning
 * days (teachers only), the early-leave lookup, and how the record is written.
 */

/** How far back a person is still asked for the reason of an unexplained lateness. */
export const LATE_REASON_LOOKBACK_DAYS = 7;

/**
 * The first day still asked about. The last week rather than today alone: a
 * person late on Monday who opens the notice on Tuesday must still find it.
 */
export function lateReasonWindowStart(today: Date): Date {
  return new Date(today.getTime() - LATE_REASON_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
}

const DEFAULT_RADIUS_METERS = 150;

export interface PresenceCoordinates {
  lat: number;
  lng: number;
  mockLocationSuspected?: boolean;
}

export interface SiteVerification {
  gps: boolean;
  network: boolean;
}

export interface SiteCheck {
  distanceMeters: number;
  verification: SiteVerification;
}

/** The parts of a school's settings that self check-in reads. */
export interface PresenceClockSettings {
  teacherCheckInEnabled?: boolean;
  staffCheckInEnabled?: boolean;
  location?: { lat: number; lng: number } | null;
  checkInRadiusMeters?: number | null;
  schoolNetworkIps?: string[] | null;
  timezone?: string | null;
}

interface ClockProfile {
  enabled(settings: PresenceClockSettings): boolean | undefined;
  disabledMessage: string;
  /** Whether the stored school location can be measured from. */
  locationSet(location: { lat: unknown; lng: unknown }): boolean;
  /** Minutes worked; throws when the check-out comes first. */
  workMinutes(checkInAt: Date, checkOutAt: Date): number;
  /** "HH:mm" on the school's clock. */
  clock(at: Date, timezone?: string | null): string;
  leaveReturned: NotificationType;
  leaveReturnedTitle(name: string): string;
  leaveReturnedBody(departed: string | null | undefined, back: string): string;
}

const REVERSED_TIMES = 'وقت الانصراف لا يمكن أن يسبق وقت الحضور';

const hourMinute = (at: Date, timeZone: string): string =>
  new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone }).format(at);

/** The teacher and staff differences that responses and records depend on today. */
const CLOCK_PROFILES: Record<PresencePersonType, ClockProfile> = {
  teacher: {
    enabled: (settings) => settings.teacherCheckInEnabled,
    disabledMessage: 'التسجيل الذاتي غير مفعّل',
    // Any number passes, NaN included; the staff check is stricter.
    locationSet: (location) => typeof location.lat === 'number' && typeof location.lng === 'number',
    // Rounds first, so a check-out under half a minute early measures -0.
    workMinutes: (checkInAt, checkOutAt) => {
      const minutes = Math.round((checkOutAt.getTime() - checkInAt.getTime()) / 60000);
      if (minutes < 0) throw new BadRequestException(REVERSED_TIMES);
      return minutes;
    },
    // No timezone reads as UTC, and an unknown one falls back to UTC.
    clock: (at, timezone) => {
      try {
        return hourMinute(at, timezone || 'UTC');
      } catch {
        return hourMinute(at, 'UTC');
      }
    },
    leaveReturned: 'leave_returned',
    leaveReturnedTitle: (name) => `عادت ${name} من الاستئذان`,
    leaveReturnedBody: (departed, back) => `خرجت الساعة ${departed} وعادت الساعة ${back}`,
  },
  staff: {
    enabled: (settings) => settings.staffCheckInEnabled,
    disabledMessage: 'التسجيل الذاتي للإداريين والمشرفين غير مفعّل',
    locationSet: (location) => Number.isFinite(location.lat) && Number.isFinite(location.lng),
    workMinutes: (checkInAt, checkOutAt) => {
      if (checkOutAt.getTime() < checkInAt.getTime()) throw new BadRequestException(REVERSED_TIMES);
      return Math.round((checkOutAt.getTime() - checkInAt.getTime()) / 60000);
    },
    // No timezone reads as Riyadh.
    clock: (at, timezone) => hourMinute(at, timezone || 'Asia/Riyadh'),
    leaveReturned: 'staff_leave_returned',
    leaveReturnedTitle: (name) => `عاد ${name} من الاستئذان`,
    leaveReturnedBody: (departed, back) => `خرج الساعة ${departed} وعاد الساعة ${back}`,
  },
};

// ─────────────────────────────────────────────── being on site

/** Self check-in is switched on, and the school's location is set. */
export function assertSelfCheckInOpen(personType: PresencePersonType, settings: PresenceClockSettings): void {
  const profile = CLOCK_PROFILES[personType];
  if (!profile.enabled(settings)) {
    throw new BadRequestException(profile.disabledMessage);
  }
  if (!settings.location || !profile.locationSet(settings.location)) {
    throw new BadRequestException('لم يتم تحديد موقع المدرسة بعد');
  }
}

/**
 * How far the person is from the school, and which checks passed: within the
 * radius (150 metres unless set), or on one of the school's networks. The IP
 * comes from `req.ip` alone; see `extractClientIp`.
 */
export function checkSite(
  settings: PresenceClockSettings & { location: { lat: number; lng: number } },
  at: PresenceCoordinates,
  req: unknown,
): SiteCheck {
  const distanceMeters = calculateHaversineDistance({ lat: at.lat, lng: at.lng }, settings.location);
  return {
    distanceMeters,
    verification: {
      gps: distanceMeters <= (settings.checkInRadiusMeters || DEFAULT_RADIUS_METERS),
      network:
        Array.isArray(settings.schoolNetworkIps) &&
        settings.schoolNetworkIps.includes(extractClientIp(req)),
    },
  };
}

export function isOffSite(site: SiteCheck): boolean {
  return !site.verification.gps && !site.verification.network;
}

/** Refuse a person who is neither within the radius nor on the school network. */
export function assertOnSite(site: SiteCheck, excused = false): void {
  if (isOffSite(site) && !excused) {
    throw new ForbiddenException(
      `الموقع الشبكي والإحداثيات خارج نطاق المدرسة (المسافة: ${site.distanceMeters} متر)`,
    );
  }
}

// ─────────────────────────────────────────────── arriving

/** Lateness and the day's expectations, as a check-in stores them. */
export function arrivalFigures(checkInAt: Date, schedule: DaySchedule, timezone?: string | null) {
  return {
    lateMinutes: computeLateMinutes(checkInAt, schedule.startTime, timezone),
    expectedWorkMinutes: schedule.expectedWorkMinutes,
    isWorkingDay: schedule.isWorkingDay,
  };
}

/** Whether to ask for a reason while the phone is still in hand. */
export function lateReasonRequired(lateMinutes: number | null | undefined): boolean {
  return (lateMinutes ?? 0) > 0;
}

/** Where a self check-in was made. Teachers on a remote-learning day check in as 'remote'. */
export function locationCheckIn(at: PresenceCoordinates, site: SiteCheck, method: 'location' | 'remote' = 'location') {
  return {
    method,
    coordinates: { lat: at.lat, lng: at.lng },
    distanceMeters: site.distanceMeters,
    verification: site.verification,
    mockLocationSuspected: at.mockLocationSuspected ?? false,
  };
}

/** A check-in entered or corrected by hand carries no location. */
export function manualCheckIn() {
  return {
    method: 'manual' as const,
    coordinates: null,
    distanceMeters: null,
    verification: { gps: false, network: false },
    mockLocationSuspected: false,
  };
}

// ─────────────────────────────────────────────── leaving

export function workMinutesBetween(personType: PresencePersonType, checkInAt: Date, checkOutAt: Date): number {
  return CLOCK_PROFILES[personType].workMinutes(checkInAt, checkOutAt);
}

/**
 * «بإذن»: an approved استئذان for the day says the school agreed to the early
 * minutes. The minutes are kept either way — the clock is the clock.
 */
export function earlyLeaveApproval(leave: { leaveAt?: string | null } | null | undefined) {
  return {
    earlyLeaveApproved: leave != null,
    approvedLeaveAt: leave?.leaveAt ?? null,
  };
}

/** Where a self check-out was made. */
export function locationCheckOut(checkOutAt: Date, at: PresenceCoordinates, site: SiteCheck) {
  return {
    checkOutAt,
    checkOutMethod: 'location' as const,
    checkOutCoordinates: { lat: at.lat, lng: at.lng },
    checkOutDistanceMeters: site.distanceMeters,
    checkOutVerification: site.verification,
    checkOutMockLocationSuspected: at.mockLocationSuspected ?? false,
  };
}

/** A check-out corrected by hand carries no location. */
export function manualCheckOut() {
  return {
    checkOutMethod: 'manual' as const,
    checkOutCoordinates: null,
    checkOutDistanceMeters: null,
    checkOutVerification: { gps: false, network: false },
    checkOutMockLocationSuspected: false,
  };
}

// ─────────────────────────────────────────────── back from a استئذان

/** Everything a check-out wrote, undone, so the rest of the day is recorded. */
export function reopenedCheckOut() {
  return {
    checkOutAt: null,
    checkOutMethod: null,
    checkOutCoordinates: null,
    checkOutDistanceMeters: null,
    checkOutVerification: null,
    checkOutMockLocationSuspected: false,
    workMinutes: null,
    earlyLeaveMinutes: null,
    earlyLeaveApproved: false,
    approvedLeaveAt: null,
  };
}

/** What the leave records about the return. */
export function leaveReturnStamp(returnedAt: Date, at: PresenceCoordinates, site: SiteCheck) {
  return {
    returnedAt,
    returnDistanceMeters: site.distanceMeters,
    returnVerification: site.verification,
    returnMockLocationSuspected: at.mockLocationSuspected ?? false,
  };
}

/** "HH:mm" on the school's clock, as each side has always read it. */
export function presenceClock(personType: PresencePersonType, at: Date, timezone?: string | null): string {
  return CLOCK_PROFILES[personType].clock(at, timezone);
}

/** The notice that someone is back in the building. */
export function leaveReturnedNotification(
  personType: PresencePersonType,
  recipientId: string,
  leave: {
    leaveRequestId: string;
    personId: string;
    name: string;
    date: string;
    departedAt: Date | null;
    returnedAt: Date;
    /** The clock time they left, or the leave's planned time when nothing was checked out. */
    departed: string | null | undefined;
    back: string;
  },
) {
  const profile = CLOCK_PROFILES[personType];
  return {
    recipientId,
    type: profile.leaveReturned,
    title: profile.leaveReturnedTitle(leave.name),
    body: profile.leaveReturnedBody(leave.departed, leave.back),
    data: {
      leaveRequestId: leave.leaveRequestId,
      [`${personType}Id`]: leave.personId,
      [`${personType}Name`]: leave.name,
      date: leave.date,
      departedAt: leave.departedAt,
      returnedAt: leave.returnedAt,
    },
  };
}
