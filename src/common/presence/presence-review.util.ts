import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import type { NotificationType } from '../../notifications/schemas/notification.schema';
import { ExcuseStatus, LateReasonStatus, ReviewVerdict } from './presence-statuses';
import { PresencePersonType } from './presence-types';

/**
 * Ruling on an absence excuse or a late reason, for teachers and staff alike.
 *
 * A ruling is given once, on something still pending; a refusal must say why;
 * the reviewer is stamped on it; it is saved before the person is told, and a
 * failed notice never undoes it. The services keep what is theirs: how they
 * find the record within the school, how they read a reviewer's id, who may
 * not rule on their own, and what they log.
 */

/** The request user as the auth guard sets it, as far as a ruling reads it. */
export interface PresenceReviewer {
  name?: string;
  username?: string;
}

/** What is stamped on a ruling. `reviewedAt` is the moment it is applied. */
export interface ReviewStamp<S> {
  status: S;
  by: Types.ObjectId | null;
  byName: string;
  note: string;
}

export interface PresenceNotice {
  title: string;
  body: string;
}

interface ReviewProfile {
  reviewerName(user: PresenceReviewer | undefined): string;
  excuseReviewed: NotificationType;
  lateReasonReviewed: NotificationType;
  markedPresentMessage: string;
}

/** The teacher and staff differences that responses and notices depend on today. */
const REVIEW_PROFILES: Record<PresencePersonType, ReviewProfile> = {
  teacher: {
    reviewerName: (user) => user?.name ?? '',
    excuseReviewed: 'teacher_absence_excuse_reviewed',
    lateReasonReviewed: 'late_reason_reviewed',
    markedPresentMessage: 'سُجِّل حضور المعلم لهذا اليوم وأُغلق العذر',
  },
  staff: {
    // Staff falls back to the login name; the teacher side never did.
    reviewerName: (user) => user?.name ?? user?.username ?? '',
    excuseReviewed: 'staff_absence_excuse_reviewed',
    lateReasonReviewed: 'staff_late_reason_reviewed',
    markedPresentMessage: 'سُجِّل حضور الموظف لهذا اليوم وأُغلق العذر',
  },
};

const joinNotice = (...parts: string[]): string => parts.filter(Boolean).join(' — ');

export function reviewerName(personType: PresencePersonType, user: PresenceReviewer | undefined): string {
  return REVIEW_PROFILES[personType].reviewerName(user);
}

/**
 * The note a ruling carries, trimmed. A refusal must give one: a refusal with
 * no reason is the one thing the person cannot answer.
 */
export function reviewNoteFor(verdict: ReviewVerdict, note?: string | null): string {
  const text = (note ?? '').trim();
  if (verdict === 'rejected' && !text) {
    throw new BadRequestException('اذكر سبب رفض العذر');
  }
  return text;
}

export function verdictMessage(verdict: ReviewVerdict): string {
  return verdict === 'accepted' ? 'تم قبول العذر' : 'تم رفض العذر';
}

// ─────────────────────────────────────────────── absence excuses

export interface ExcuseReviewFields {
  status: ExcuseStatus;
  reviewedBy: Types.ObjectId | null;
  reviewedByName: string;
  reviewedAt: Date | null;
  reviewNote: string;
}

/** An excuse is ruled on once. Whatever it says after that stands. */
export function assertExcusePending(excuse: { status: ExcuseStatus }): void {
  if (excuse.status !== 'pending') {
    throw new ConflictException('تمت مراجعة هذا العذر بالفعل');
  }
}

/** A pending excuse, or the reason it cannot be acted on. */
export async function findPendingExcuse<T extends { status: ExcuseStatus }>(
  id: string,
  parseId: (value: unknown) => Types.ObjectId | null,
  findById: (id: Types.ObjectId) => PromiseLike<T | null>,
): Promise<T> {
  const excuseId = parseId(id);
  if (!excuseId) throw new BadRequestException('معرّف العذر غير صالح');
  const excuse = await findById(excuseId);
  if (!excuse) throw new NotFoundException('العذر غير موجود');
  assertExcusePending(excuse);
  return excuse;
}

export function stampExcuseReview(excuse: ExcuseReviewFields, stamp: ReviewStamp<ExcuseStatus>): void {
  excuse.status = stamp.status;
  excuse.reviewedBy = stamp.by;
  excuse.reviewedByName = stamp.byName;
  excuse.reviewedAt = new Date();
  excuse.reviewNote = stamp.note;
}

export function excuseVerdictNotice(verdict: ReviewVerdict, dateLabel: string, note: string): PresenceNotice {
  return {
    title: verdict === 'accepted' ? 'تم قبول عذر الغياب' : 'لم يُقبل عذر الغياب',
    body: joinNotice(`غياب ${dateLabel}`, note),
  };
}

export function markedPresentNotice(dateLabel: string, note: string): PresenceNotice {
  return {
    title: 'سُجِّل حضورك',
    body: joinNotice(`يوم ${dateLabel} مسجّل حضورًا لا غيابًا`, note),
  };
}

export function markedPresentMessage(personType: PresencePersonType): string {
  return REVIEW_PROFILES[personType].markedPresentMessage;
}

/** What the person is sent about their excuse, whatever became of it. */
export function excuseReviewedNotification(
  personType: PresencePersonType,
  recipientId: unknown,
  excuse: { _id: unknown; status: ExcuseStatus; reviewNote?: string | null },
  dateLabel: string,
  notice: PresenceNotice,
) {
  return {
    recipientId,
    type: REVIEW_PROFILES[personType].excuseReviewed,
    title: notice.title,
    body: notice.body,
    data: {
      excuseId: String(excuse._id),
      date: dateLabel,
      status: excuse.status,
      note: excuse.reviewNote ?? '',
    },
  };
}

// ─────────────────────────────────────────────── late reasons

export interface LateReasonReviewFields {
  _id: unknown;
  lateMinutes: number | null;
  lateReason?: string | null;
  lateReasonStatus: LateReasonStatus | null;
  lateReasonReviewedBy: Types.ObjectId | null;
  lateReasonReviewedByName: string;
  lateReasonReviewedAt: Date | null;
  lateReasonReviewNote: string;
}

/**
 * A late reason can be ruled on when the record exists, carries a reason,
 * and has no ruling yet. A reason whose status was never set counts as
 * waiting.
 */
export function assertLateReasonReviewable<T extends { lateReason?: string | null; lateReasonStatus?: string | null }>(
  record: T | null | undefined,
): asserts record is T {
  if (!record) throw new NotFoundException('سجل الحضور غير موجود');
  if (!record.lateReason) {
    throw new BadRequestException('لا يوجد سبب تأخير لمراجعته');
  }
  if (record.lateReasonStatus && record.lateReasonStatus !== 'pending') {
    throw new ConflictException('تمت مراجعة هذا السبب بالفعل');
  }
}

export function stampLateReasonReview(record: LateReasonReviewFields, stamp: ReviewStamp<ReviewVerdict>): void {
  record.lateReasonStatus = stamp.status;
  record.lateReasonReviewedBy = stamp.by;
  record.lateReasonReviewedByName = stamp.byName;
  record.lateReasonReviewedAt = new Date();
  record.lateReasonReviewNote = stamp.note;
}

/** What the person is sent about the ruling on their late reason. */
export function lateReasonReviewedNotification(
  personType: PresencePersonType,
  recipientId: unknown,
  record: LateReasonReviewFields,
  verdict: ReviewVerdict,
  dateLabel: string,
  note: string,
) {
  return {
    recipientId,
    type: REVIEW_PROFILES[personType].lateReasonReviewed,
    title: verdict === 'accepted' ? 'تم قبول عذر التأخير' : 'لم يُقبل عذر التأخير',
    body: joinNotice(`تأخير ${dateLabel} · ${record.lateMinutes} دقيقة`, note),
    data: {
      attendanceId: String(record._id),
      date: dateLabel,
      lateMinutes: record.lateMinutes,
      lateReasonStatus: record.lateReasonStatus,
      note,
    },
  };
}

export function lateReasonReviewResult(verdict: ReviewVerdict, record: LateReasonReviewFields) {
  return {
    status: true,
    message: verdictMessage(verdict),
    data: {
      attendanceId: String(record._id),
      lateReasonStatus: record.lateReasonStatus,
      lateReasonReviewNote: record.lateReasonReviewNote,
      lateReasonReviewedAt: record.lateReasonReviewedAt,
    },
  };
}

/**
 * The part of the review queue's filter that a status decides. Anything that
 * is not 'missing' or a verdict reads as what is waiting on a decision.
 */
export function lateReasonQueueFilter(status?: string):
  | { lateReason: null }
  | { lateReasonStatus: ReviewVerdict }
  | { lateReason: { $ne: null }; lateReasonStatus: 'pending' } {
  const wanted = status ?? 'pending';
  switch (wanted) {
    case 'missing':
      return { lateReason: null };
    case 'accepted':
    case 'rejected':
      return { lateReasonStatus: wanted };
    default:
      return { lateReason: { $ne: null }, lateReasonStatus: 'pending' };
  }
}
