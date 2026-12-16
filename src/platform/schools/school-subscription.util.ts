import { Model, Types } from 'mongoose';
import { schoolDayKey, todayAtSchool } from '../../common/utils/school-date.util';

/**
 * A school's subscription: which states exist, which of them let the school
 * in, and the dates that move it between them.
 *
 * Kept out of SchoolsService on purpose. Login and TenantGuard both have to
 * answer "may this school be used right now", and TenantGuard runs in every
 * module of the app, where SchoolsService cannot be injected. They all read
 * the same rules from here so the answer cannot drift between them.
 */

export const SUBSCRIPTION_STATUSES = [
  'pending',
  'trialing',
  'active',
  'expired',
  'suspended',
  'rejected',
  // Legacy. Still valid on old documents, never set any more.
  'cancelled',
  'past_due',
] as const;

export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/** The only statuses in which a school may be used. */
export const LIVE_STATUSES: SubscriptionStatus[] = ['trialing', 'active'];

export const SUBSCRIPTION_ACTIONS = [
  'registered',
  'approved',
  'rejected',
  'renewed',
  'suspended',
  'reactivated',
  'expired',
  'edited',
] as const;

export type SubscriptionAction = (typeof SUBSCRIPTION_ACTIONS)[number];

/**
 * The status and isActive, always together.
 *
 * isActive is what login and TenantGuard read; the status is what a person
 * reads. Setting one without the other is how a school ends up "active" and
 * locked out, or "suspended" and still signing in. Every write goes through
 * here.
 */
export function statusPatch(status: SubscriptionStatus) {
  return { subscriptionStatus: status, isActive: LIVE_STATUSES.includes(status) };
}

/** Arabic name of a status, for 409 messages. */
export const STATUS_LABELS: Record<string, string> = {
  pending: 'قيد المراجعة',
  trialing: 'تجريبية',
  active: 'نشطة',
  expired: 'منتهية',
  suspended: 'موقوفة',
  rejected: 'مرفوضة',
  cancelled: 'ملغاة',
  past_due: 'متأخرة السداد',
};

export type SchoolBlock = { code: string; message: string };

/** What a blocked school is told, by status. Shared by login and TenantGuard. */
export const SCHOOL_BLOCKS: Record<'pending' | 'expired' | 'suspended' | 'rejected', SchoolBlock> = {
  pending: {
    code: 'SCHOOL_PENDING',
    message: 'طلب اشتراك مدرستكم قيد المراجعة، وسيتواصل معكم فريق نسق قريبًا.',
  },
  expired: {
    code: 'SCHOOL_EXPIRED',
    message: 'انتهى اشتراك المدرسة، يرجى التواصل مع فريق نسق لتجديده.',
  },
  suspended: {
    code: 'SCHOOL_SUSPENDED',
    message: 'المدرسة معطلة حالياً، يرجى التواصل مع فريق نسق.',
  },
  rejected: {
    code: 'SCHOOL_REJECTED',
    message: 'لم تتم الموافقة على طلب اشتراك المدرسة، يرجى التواصل مع فريق نسق.',
  },
};

/**
 * Why this school may not be used now, or null if it may.
 *
 * `expire: true` means the school is still marked live but its end date has
 * passed: the caller blocks it and flips it to expired straight away, so a
 * school is never let in for the hour before the cron gets to it.
 *
 * An inactive school in a status with no message of its own (the legacy
 * cancelled and past_due) is told it is suspended, which is what it is.
 */
export function schoolAccessBlock(
  school: { isActive?: boolean; subscriptionStatus?: string; subscriptionEndsAt?: Date | string | null },
  now: Date = new Date(),
): (SchoolBlock & { expire: boolean }) | null {
  if (!school.isActive) {
    const block = SCHOOL_BLOCKS[school.subscriptionStatus as keyof typeof SCHOOL_BLOCKS] ?? SCHOOL_BLOCKS.suspended;
    return { ...block, expire: false };
  }
  if (school.subscriptionEndsAt && new Date(school.subscriptionEndsAt).getTime() <= now.getTime()) {
    return { ...SCHOOL_BLOCKS.expired, expire: true };
  }
  return null;
}

/** Live schools whose end date has passed: what the expiry job and expire() both match. */
export function dueForExpiryFilter(now: Date = new Date()) {
  return {
    isActive: true,
    subscriptionStatus: { $in: LIVE_STATUSES },
    // $lte never matches null, so schools with no end date are never caught.
    subscriptionEndsAt: { $lte: now },
  };
}

/**
 * Flip one school to expired, if it is still due.
 *
 * The filter is the guard: two callers racing (the cron and a login, or two
 * cron runs) both send this, and only the first one matches, so the history
 * gets one `expired` entry. Returns whether this call did the flip.
 */
export async function expireSchool(
  schoolModel: Model<any>,
  id: string | Types.ObjectId,
  now: Date = new Date(),
): Promise<boolean> {
  const result = await schoolModel
    .updateOne(
      { _id: id, ...dueForExpiryFilter(now) },
      {
        $set: statusPatch('expired'),
        $push: { subscriptionHistory: { action: 'expired', at: now, by: null, status: 'expired' } },
      },
    )
    .setOptions({ skipTenantScope: true });
  return result.modifiedCount > 0;
}

// ── Dates ────────────────────────────────────────────────────────────────
//
// The super admin picks a day, not an instant. A subscription "until 30 June"
// means the school works all of 30 June in Riyadh, so it is stored as the last
// millisecond of that day there. Riyadh has no daylight saving; +03:00 is
// fixed.

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar day written YYYY-MM-DD (2026-02-30 is not one). */
export function isDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_KEY.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** 23:59:59.999 Riyadh on that day. */
export function endOfSchoolDay(day: string): Date {
  return new Date(`${day}T23:59:59.999+03:00`);
}

/** 00:00 Riyadh on that day. */
export function startOfSchoolDay(day: string): Date {
  return new Date(`${day}T00:00:00.000+03:00`);
}

function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Whole days from today (Riyadh) to the end date's day. 0 on the last day,
 * negative once it has passed, null when there is no end date.
 */
export function daysLeft(endsAt: Date | string | null | undefined, now: Date = new Date()): number | null {
  if (!endsAt) return null;
  const end = Date.parse(`${schoolDayKey(endsAt)}T00:00:00.000Z`);
  const today = Date.parse(`${todayAtSchool(now)}T00:00:00.000Z`);
  return Math.round((end - today) / 86_400_000);
}

/** How far ahead "expiring" looks. */
export const EXPIRING_WINDOW_DAYS = 30;

/** Live schools that end within the next 30 days (daysLeft 0–30), not those already past. */
export function expiringFilter(now: Date = new Date()) {
  return {
    isActive: true,
    subscriptionEndsAt: {
      $gt: now,
      $lte: endOfSchoolDay(addDays(todayAtSchool(now), EXPIRING_WINDOW_DAYS)),
    },
  };
}
