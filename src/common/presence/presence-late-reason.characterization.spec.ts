import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Model, Types } from 'mongoose';
import { Admin } from '../../admin/schemas/admin.schema';
import { NotificationsService } from '../../notifications/notifications.service';
import { School } from '../../platform/schools/schemas/school.schema';
import { LeaveRequest } from '../../duty/schemas/leave-request.schema';
import {
  ListStaffLateReasonsDto,
  ReviewStaffLateReasonDto,
} from '../../staff-attendance/dto/staff-late-reason.dto';
import { StaffAttendance } from '../../staff-attendance/schemas/staff-attendance.schema';
import { StaffLeaveRequest } from '../../staff-attendance/schemas/staff-leave-request.schema';
import { StaffAttendanceService } from '../../staff-attendance/staff-attendance.service';
import {
  ListLateReasonsDto,
  ReviewLateReasonDto,
} from '../../teacher-attendance/dto/review-late-reason.dto';
import { TeacherAttendance } from '../../teacher-attendance/schemas/teacher-attendance.schema';
import { TeacherAbsenceExcuseService } from '../../teacher-attendance/teacher-absence-excuse.service';
import { TeacherAttendanceService } from '../../teacher-attendance/teacher-attendance.service';
import { Teacher } from '../../teachers/schemas/teacher.schema';

type PersonType = 'teacher' | 'staff';
interface Reviewer { userId: string; schoolId: string; name?: string; username?: string }

/**
 * Pins the late-reason review rules of both attendance services before they
 * share one implementation (X-1b). Differences between teacher and staff are
 * pinned as they are today, not as they might be made to agree.
 */
describe('Late-reason status compatibility', () => {
  const recordId = '6ab000000000000000000011';
  const personId = '6ab000000000000000000012';
  const reviewerId = '6ab000000000000000000013';
  const schoolId = '6ab000000000000000000014';
  const now = new Date('2026-12-14T07:00:00.000Z');
  const reviewer: Reviewer = { userId: reviewerId, schoolId, name: 'reviewer' };
  const model = <T>(stub: object) => stub as unknown as Model<T>;

  beforeEach(() => jest.useFakeTimers().setSystemTime(now));
  afterEach(() => jest.useRealTimers());

  const build = (kind: PersonType, options: {
    lateReason?: string | null;
    status?: 'pending' | 'accepted' | 'rejected' | null;
    missing?: boolean;
    saveError?: Error;
    notificationError?: Error;
  } = {}) => {
    const events: string[] = [];
    const save = jest.fn(async () => {
      events.push('saved');
      if (options.saveError) throw options.saveError;
    });
    const record = {
      _id: new Types.ObjectId(recordId),
      teacherId: new Types.ObjectId(personId),
      staffId: new Types.ObjectId(personId),
      name: 'person', role: 'SUPERVISOR',
      date: new Date('2026-09-27T00:00:00.000Z'), lateMinutes: 20,
      lateReason: options.lateReason === undefined ? 'traffic' : options.lateReason,
      lateReasonStatus: options.status === undefined ? 'pending' : options.status,
      lateReasonReviewedBy: null as Types.ObjectId | null,
      lateReasonReviewedByName: '', lateReasonReviewedAt: null as Date | null,
      lateReasonReviewNote: '', save,
    };
    const lookup = jest.fn(async () => options.missing ? null : record);
    const notify = jest.fn(async () => {
      events.push('notified');
      if (options.notificationError) throw options.notificationError;
    });
    const notifications = { notify } as unknown as NotificationsService;

    const chain = () => {
      const query = {
        populate: () => query, sort: () => query, skip: () => query, limit: () => query,
        lean: () => query, exec: async () => [],
      };
      return query;
    };
    const find = jest.fn(chain);
    const countDocuments = jest.fn(() => ({ exec: async () => 0 }));

    const teacher = new TeacherAttendanceService(
      model<TeacherAttendance>({ findById: lookup, find, countDocuments }),
      model<Teacher>({}), model<School>({}), model<LeaveRequest>({}), model<Admin>({}),
      notifications, {} as TeacherAbsenceExcuseService,
    );
    const staff = new StaffAttendanceService(
      model<StaffAttendance>({ findOne: lookup, find, countDocuments }),
      model<Admin>({}), model<School>({}), model<StaffLeaveRequest>({}), notifications,
    );
    return {
      record, save, lookup, notify, events, find,
      review: (dto: ReviewLateReasonDto, user: Reviewer = reviewer) =>
        kind === 'teacher' ? teacher.reviewLateReason(recordId, user, dto) : staff.reviewLateReason(user, recordId, dto),
      list: (status?: string) =>
        kind === 'teacher'
          ? teacher.listLateReasons({ status } as ListLateReasonsDto)
          : staff.listLateReasons(reviewer, { status } as ListStaffLateReasonsDto),
    };
  };

  describe.each(['teacher', 'staff'] as const)('%s rules', kind => {
    const type = kind === 'teacher' ? 'late_reason_reviewed' : 'staff_late_reason_reviewed';

    it('keeps the missing-record response', async () => {
      const fixture = build(kind, { missing: true });
      await expect(fixture.review({ verdict: 'accepted' }))
        .rejects.toMatchObject({ status: 404, message: 'سجل الحضور غير موجود' });
    });

    it('refuses a record with no reason before looking at its status', async () => {
      const fixture = build(kind, { lateReason: null, status: 'accepted' });
      await expect(fixture.review({ verdict: 'accepted' }))
        .rejects.toMatchObject({ status: 400, message: 'لا يوجد سبب تأخير لمراجعته' });
      expect(fixture.save).not.toHaveBeenCalled();
    });

    it.each(['accepted', 'rejected'] as const)('refuses a second ruling after %s without saving or notifying', async status => {
      const fixture = build(kind, { status });
      await expect(fixture.review({ verdict: 'rejected', note: 'reason' }))
        .rejects.toMatchObject({ status: 409, message: 'تمت مراجعة هذا السبب بالفعل' });
      expect(fixture.save).not.toHaveBeenCalled();
      expect(fixture.notify).not.toHaveBeenCalled();
    });

    it('still rules on a reason whose status was never set', async () => {
      const fixture = build(kind, { status: null });
      await expect(fixture.review({ verdict: 'accepted' })).resolves.toMatchObject({ status: true });
      expect(fixture.record.lateReasonStatus).toBe('accepted');
    });

    it('refuses a whitespace-only rejection before mutating the record', async () => {
      const fixture = build(kind);
      await expect(fixture.review({ verdict: 'rejected', note: '   ' }))
        .rejects.toMatchObject({ status: 400, message: 'اذكر سبب رفض العذر' });
      expect(fixture.record.lateReasonStatus).toBe('pending');
      expect(fixture.save).not.toHaveBeenCalled();
    });

    it('accepts, stamps the reviewer, saves first and keeps the notification payload', async () => {
      const fixture = build(kind);
      const result = await fixture.review({ verdict: 'accepted', note: '  fine  ' });
      expect(result).toEqual({ status: true, message: 'تم قبول العذر', data: {
        attendanceId: recordId, lateReasonStatus: 'accepted',
        lateReasonReviewNote: 'fine', lateReasonReviewedAt: now,
      } });
      expect(fixture.record).toMatchObject({
        lateReasonStatus: 'accepted', lateReasonReviewedBy: new Types.ObjectId(reviewerId),
        lateReasonReviewedByName: 'reviewer', lateReasonReviewedAt: now, lateReasonReviewNote: 'fine',
      });
      expect(fixture.events).toEqual(['saved', 'notified']);
      expect(fixture.notify).toHaveBeenCalledWith({
        recipientId: new Types.ObjectId(personId), type,
        title: 'تم قبول عذر التأخير', body: 'تأخير 2026-09-27 · 20 دقيقة — fine',
        data: { attendanceId: recordId, date: '2026-09-27', lateMinutes: 20, lateReasonStatus: 'accepted', note: 'fine' },
      });
    });

    it('rejects with a trimmed note and keeps the rejected wording', async () => {
      const fixture = build(kind);
      const result = await fixture.review({ verdict: 'rejected', note: '  repeated  ' });
      expect(result).toMatchObject({ message: 'تم رفض العذر', data: { lateReasonStatus: 'rejected', lateReasonReviewNote: 'repeated' } });
      expect(fixture.notify).toHaveBeenCalledWith(expect.objectContaining({
        title: 'لم يُقبل عذر التأخير', body: 'تأخير 2026-09-27 · 20 دقيقة — repeated',
      }));
    });

    it('leaves the note out of the body when there is none', async () => {
      const fixture = build(kind);
      await fixture.review({ verdict: 'accepted' });
      expect(fixture.notify).toHaveBeenCalledWith(expect.objectContaining({ body: 'تأخير 2026-09-27 · 20 دقيقة' }));
    });

    it('keeps the existing own-record policy', async () => {
      const fixture = build(kind);
      const result = fixture.review({ verdict: 'accepted' }, { userId: personId, schoolId, name: 'person' });
      if (kind === 'staff') {
        await expect(result).rejects.toMatchObject({
          status: 403, message: 'لا يمكن تسجيل أو تعديل أو حذف حضورك بنفسك. اطلب ذلك من مالك المدرسة.',
        });
        expect(fixture.save).not.toHaveBeenCalled();
      } else {
        await expect(result).resolves.toMatchObject({ status: true });
      }
    });

    it('checks the status before the own-record policy, and the policy before the note', async () => {
      const own = { userId: personId, schoolId, name: 'person' };
      const reviewed = build(kind, { status: 'accepted' });
      await expect(reviewed.review({ verdict: 'accepted' }, own)).rejects.toMatchObject({ status: 409 });
      const blank = build(kind);
      await expect(blank.review({ verdict: 'rejected', note: ' ' }, own))
        .rejects.toMatchObject({ status: kind === 'staff' ? 403 : 400 });
    });

    it.each([undefined, ''])('keeps the username fallback when name is %p', async name => {
      const fixture = build(kind);
      await fixture.review({ verdict: 'accepted' }, { userId: reviewerId, schoolId, name, username: 'fallback' });
      expect(fixture.record.lateReasonReviewedByName).toBe(kind === 'staff' && name === undefined ? 'fallback' : '');
    });

    it('does not notify when saving fails', async () => {
      const failure = new Error('save failed');
      const fixture = build(kind, { saveError: failure });
      await expect(fixture.review({ verdict: 'accepted' })).rejects.toBe(failure);
      expect(fixture.notify).not.toHaveBeenCalled();
    });

    it('keeps a saved ruling when notification fails', async () => {
      const fixture = build(kind, { notificationError: new Error('notification failed') });
      await expect(fixture.review({ verdict: 'accepted' })).resolves.toMatchObject({ status: true, data: { lateReasonStatus: 'accepted' } });
      expect(fixture.save).toHaveBeenCalledTimes(1);
    });

    it.each([
      [undefined, { lateReason: { $ne: null }, lateReasonStatus: 'pending' }],
      ['pending', { lateReason: { $ne: null }, lateReasonStatus: 'pending' }],
      ['missing', { lateReason: null }],
      ['accepted', { lateReasonStatus: 'accepted' }],
      ['rejected', { lateReasonStatus: 'rejected' }],
      ['unknown', { lateReason: { $ne: null }, lateReasonStatus: 'pending' }],
    ])('keeps the queue filter for status %p', async (status, fragment) => {
      const fixture = build(kind);
      await fixture.list(status);
      const scope = kind === 'staff' ? { schoolId: new Types.ObjectId(schoolId) } : {};
      expect(fixture.find).toHaveBeenCalledWith({ ...scope, lateMinutes: { $gt: 0 }, ...fragment });
    });
  });

  it.each(['pending', 'accepted', 'rejected', 'missing', 'marked_present'])('keeps list status validation for %s', async status => {
    const teacher = await validate(plainToInstance(ListLateReasonsDto, { status }));
    const staff = await validate(plainToInstance(ListStaffLateReasonsDto, { status }));
    expect(teacher.map(error => error.constraints)).toEqual(staff.map(error => error.constraints));
    expect(teacher.map(error => error.constraints)).toEqual(status === 'marked_present'
      ? [{ isIn: 'status must be one of the following values: pending, accepted, rejected, missing' }] : []);
  });

  it.each(['accepted', 'rejected', 'pending', 'missing'])('keeps verdict validation for %s', async verdict => {
    const teacher = await validate(plainToInstance(ReviewLateReasonDto, { verdict }));
    const staff = await validate(plainToInstance(ReviewStaffLateReasonDto, { verdict }));
    expect(teacher.map(error => error.constraints)).toEqual(staff.map(error => error.constraints));
    expect(teacher.map(error => error.constraints)).toEqual(
      ['accepted', 'rejected'].includes(verdict) ? [] : [{ isIn: 'القرار يجب أن يكون accepted أو rejected' }],
    );
  });
});
