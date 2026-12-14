import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { NotificationType } from '../../notifications/schemas/notification.schema';
import { normalizeDate } from '../utils/calendar-day.util';
import { lateReasonWindowStart } from './presence-clock.util';
import { LateReasonStatus } from './presence-statuses';
import { PresencePersonType } from './presence-types';

/**
 * Asking for and recording the person's own explanation of a lateness, for
 * teachers and staff alike: the 7-day open-dialog query and response, single-
 * submission checks, saving as 'pending', and announcing to school reviewers.
 *
 * The services keep what is theirs: which calendar day counts as today
 * (UTC for teachers, school timezone for staff), school/tenant scoping, and
 * who among the school's admins is notified.
 */

export interface PendingLateReasonRecord {
  _id: unknown;
  date?: Date | string | null;
  lateMinutes?: number | null;
  checkInAt?: Date | null;
}

export interface LateReasonSubmittableRecord {
  _id: unknown;
  teacherId?: unknown;
  staffId?: unknown;
  name?: string | null;
  role?: string | null;
  lateMinutes?: number | null;
  lateReason?: string | null;
  lateReasonAt?: Date | null;
  lateReasonStatus?: LateReasonStatus | null;
  save(): Promise<unknown>;
}

export interface LateReasonNoticeInput {
  recipientId: string;
  type: NotificationType;
  title: string;
  body: string;
  data: Record<string, unknown>;
}

export interface SubmitLateReasonOptions {
  personType: PresencePersonType;
  date: Date;
  reason: string;
  record: LateReasonSubmittableRecord | null;
  loadAdminIds: () => Promise<string[]>;
  notify: (input: LateReasonNoticeInput) => Promise<void>;
  onNoticeError?: (recordId: unknown, error: unknown) => void;
}

interface LateReasonSubmissionProfile {
  fallbackName: string;
  notificationType: NotificationType;
  swallowNoticeError: boolean;
  recordDate(value: Date | string | null | undefined): Date;
  notificationData(
    record: LateReasonSubmittableRecord,
    personName: string,
    dateLabel: string,
    reason: string,
  ): Record<string, unknown>;
}

const LATE_REASON_SUBMISSION_PROFILES: Record<
  PresencePersonType,
  LateReasonSubmissionProfile
> = {
  teacher: {
    fallbackName: 'المعلم',
    notificationType: 'late_reason_submitted',
    // Teacher notices are awaited outside try/catch today; preserved as-is.
    swallowNoticeError: false,
    recordDate: (value) => normalizeDate(value ?? undefined),
    notificationData: (record, personName, dateLabel, reason) => ({
      attendanceId: String(record._id),
      teacherId: String(record.teacherId),
      teacherName: personName,
      date: dateLabel,
      lateMinutes: record.lateMinutes,
      reason,
      hasReason: true,
    }),
  },
  staff: {
    fallbackName: 'الموظف',
    notificationType: 'staff_late_reason_submitted',
    swallowNoticeError: true,
    recordDate: (value) => (value ? new Date(value) : new Date(Number.NaN)),
    notificationData: (record, personName, dateLabel, reason) => ({
      attendanceId: String(record._id),
      staffId: String(record.staffId),
      staffName: personName,
      role: record.role,
      date: dateLabel,
      lateMinutes: record.lateMinutes,
      reason,
      hasReason: true,
    }),
  },
};

/** Filter for unexplained latenesses within the 7-day lookback window ending at `today`. */
export function pendingLateReasonFilter(today: Date) {
  return {
    date: { $gte: lateReasonWindowStart(today), $lte: today },
    lateMinutes: { $gt: 0 },
    lateReason: null,
  };
}

/** Shape the pending late-reason prompt from the newest matching record, or none. */
export function pendingLateReasonResult(
  personType: PresencePersonType,
  today: Date,
  record: PendingLateReasonRecord | null,
) {
  if (!record) {
    return { status: true as const, data: { pending: false as const } };
  }

  const recordDate = LATE_REASON_SUBMISSION_PROFILES[personType].recordDate(record.date);
  return {
    status: true as const,
    data: {
      pending: true as const,
      attendanceId: String(record._id),
      date: recordDate.toISOString().slice(0, 10),
      isToday: recordDate.getTime() === today.getTime(),
      lateMinutes: record.lateMinutes,
      checkInAt: record.checkInAt,
    },
  };
}

/** Validate, save once as 'pending', and announce a submitted late reason. */
export async function submitLateReasonRecord(options: SubmitLateReasonOptions) {
  const { personType, date, record, loadAdminIds, notify, onNoticeError } = options;

  if (!record) {
    throw new NotFoundException('لا يوجد سجل حضور لك في هذا التاريخ');
  }
  if (!record.lateMinutes || record.lateMinutes <= 0) {
    throw new BadRequestException('لا يوجد تأخير مسجل في هذا اليوم');
  }
  if (record.lateReason) {
    throw new ConflictException('تم إرسال سبب التأخير لهذا اليوم بالفعل');
  }

  const reason = options.reason.trim();
  record.lateReason = reason;
  record.lateReasonAt = new Date();
  // Waiting on the school from the moment it is written, so it lands in the
  // review list rather than sitting in a field nobody rules on.
  record.lateReasonStatus = 'pending';
  await record.save();

  const profile = LATE_REASON_SUBMISSION_PROFILES[personType];
  const dateLabel = date.toISOString().slice(0, 10);
  const personName = record.name || profile.fallbackName;

  const sendNotices = async () => {
    const admins = await loadAdminIds();
    await Promise.all(
      admins.map((recipientId) =>
        notify({
          recipientId,
          type: profile.notificationType,
          title: `سبب تأخير ${personName}`,
          body: `${dateLabel} · تأخر ${record.lateMinutes} دقيقة — ${reason}`,
          data: profile.notificationData(record, personName, dateLabel, reason),
        }),
      ),
    );
  };

  if (profile.swallowNoticeError) {
    try {
      await sendNotices();
    } catch (error) {
      onNoticeError?.(record._id, error);
    }
  } else {
    await sendNotices();
  }

  return {
    status: true,
    message: 'تم إرسال سبب التأخير إلى إدارة المدرسة',
    data: {
      attendanceId: String(record._id),
      date: dateLabel,
      lateMinutes: record.lateMinutes,
      lateReason: record.lateReason,
      lateReasonAt: record.lateReasonAt,
    },
  };
}
