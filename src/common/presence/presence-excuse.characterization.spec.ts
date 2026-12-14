import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Model, Types } from 'mongoose';
import { Admin } from '../../admin/schemas/admin.schema';
import { NotificationsService } from '../../notifications/notifications.service';
import { School } from '../../platform/schools/schemas/school.schema';
import {
  ListStaffAbsenceExcusesDto,
  ReviewStaffAbsenceExcuseDto,
} from '../../staff-attendance/dto/staff-absence-excuse.dto';
import { StaffAbsenceExcuse } from '../../staff-attendance/schemas/staff-absence-excuse.schema';
import { StaffAttendance } from '../../staff-attendance/schemas/staff-attendance.schema';
import { StaffAbsenceExcuseService } from '../../staff-attendance/staff-absence-excuse.service';
import { StaffAttendanceService } from '../../staff-attendance/staff-attendance.service';
import {
  ListAbsenceExcusesDto,
  ReviewAbsenceExcuseDto,
} from '../../teacher-attendance/dto/absence-excuse.dto';
import {
  EXCUSE_STATUSES,
  ExcuseStatus,
  TeacherAbsenceExcuse,
} from '../../teacher-attendance/schemas/teacher-absence-excuse.schema';
import { TeacherAttendance } from '../../teacher-attendance/schemas/teacher-attendance.schema';
import { TeacherAbsenceExcuseService } from '../../teacher-attendance/teacher-absence-excuse.service';
import { Teacher } from '../../teachers/schemas/teacher.schema';

type PersonType = 'teacher' | 'staff';
interface Reviewer { userId?: string; name?: string; username?: string }

describe('Excuse status compatibility', () => {
  const excuseId = '6ab000000000000000000001';
  const personId = '6ab000000000000000000002';
  const reviewerId = '6ab000000000000000000003';
  const now = new Date('2026-12-14T07:00:00.000Z');
  const reviewer = { userId: reviewerId, name: 'reviewer' };
  const model = <T>(stub: object) => stub as unknown as Model<T>;

  beforeEach(() => jest.useFakeTimers().setSystemTime(now));
  afterEach(() => jest.useRealTimers());

  const build = (kind: PersonType, options: {
    status?: ExcuseStatus;
    missing?: boolean;
    saveError?: Error;
    notificationError?: Error;
  } = {}) => {
    const events: string[] = [];
    const save = jest.fn(async () => {
      events.push('saved');
      if (options.saveError) throw options.saveError;
    });
    const excuse = {
      _id: new Types.ObjectId(excuseId),
      teacherId: new Types.ObjectId(personId), teacherName: 'person',
      staffId: new Types.ObjectId(personId), staffName: 'person', role: 'SUPERVISOR',
      date: new Date('2026-09-27T00:00:00.000Z'), reason: 'reason', attachment: null,
      status: options.status ?? 'pending', submittedAt: new Date('2026-09-28T00:00:00.000Z'),
      reviewedBy: null as Types.ObjectId | null, reviewedByName: '',
      reviewedAt: null as Date | null, reviewNote: '', save,
    };
    const findById = jest.fn(async () => options.missing ? null : excuse);
    const notify = jest.fn(async () => {
      events.push('notified');
      if (options.notificationError) throw options.notificationError;
    });
    const notifications = { notify } as unknown as NotificationsService;
    const teacher = new TeacherAbsenceExcuseService(
      model<TeacherAbsenceExcuse>({ findById }), model<TeacherAttendance>({}),
      model<Teacher>({}), model<School>({}), model<Admin>({}), notifications,
    );
    const staff = new StaffAbsenceExcuseService(
      model<StaffAbsenceExcuse>({ findById }),
      model<StaffAttendance>({ exists: async () => true }),
      model<Admin>({}), model<School>({}), {} as StaffAttendanceService, notifications,
    );
    return {
      excuse, save, findById, notify, events,
      review: (dto: ReviewAbsenceExcuseDto, user: Reviewer = reviewer, id = excuseId) =>
        kind === 'teacher' ? teacher.review(id, user, dto) : staff.review(user, id, dto),
      markPresent: (user: Reviewer = reviewer, note?: string, id = excuseId) =>
        kind === 'teacher' ? teacher.markPresent(id, user, note) : staff.markPresent(user, id, undefined, note),
    };
  };

  describe.each(['teacher', 'staff'] as const)('%s rules', kind => {
    const terminal = ['accepted', 'rejected', 'marked_present'] as const;
    const transitions = terminal.flatMap(status => ['accept', 'reject', 'markPresent'].map(action => ({ status, action })));

    it.each(transitions)('refuses $action after $status without saving or notifying', async ({ status, action }) => {
      const fixture = build(kind, { status });
      const result = action === 'markPresent' ? fixture.markPresent() : fixture.review({
        verdict: action === 'accept' ? 'accepted' : 'rejected', note: 'reason',
      });
      await expect(result).rejects.toMatchObject({ status: 409, message: 'تمت مراجعة هذا العذر بالفعل' });
      expect(fixture.save).not.toHaveBeenCalled();
      expect(fixture.notify).not.toHaveBeenCalled();
    });

    it('accepts pending, stamps the reviewer, saves first and keeps the notification payload', async () => {
      const fixture = build(kind);
      const result = await fixture.review({ verdict: 'accepted', note: '  approved  ' });
      expect(result).toMatchObject({ status: true, message: 'تم قبول العذر', data: {
        id: excuseId, status: 'accepted', reviewNote: 'approved', reviewedAt: now,
      } });
      expect(fixture.excuse).toMatchObject({
        status: 'accepted', reviewedBy: new Types.ObjectId(reviewerId),
        reviewedByName: 'reviewer', reviewedAt: now, reviewNote: 'approved',
      });
      expect(fixture.events).toEqual(['saved', 'notified']);
      expect(fixture.notify).toHaveBeenCalledWith({
        recipientId: new Types.ObjectId(personId), type: `${kind}_absence_excuse_reviewed`,
        title: 'تم قبول عذر الغياب', body: 'غياب 2026-09-27 — approved',
        data: { excuseId, date: '2026-09-27', status: 'accepted', note: 'approved' },
      });
    });

    it('refuses a whitespace-only rejection before mutating the excuse', async () => {
      const fixture = build(kind);
      await expect(fixture.review({ verdict: 'rejected', note: '   ' }))
        .rejects.toMatchObject({ status: 400, message: 'اذكر سبب رفض العذر' });
      expect(fixture.excuse.status).toBe('pending');
      expect(fixture.save).not.toHaveBeenCalled();
      expect(fixture.notify).not.toHaveBeenCalled();
    });

    it('rejects with a trimmed note and keeps the rejected notification', async () => {
      const fixture = build(kind);
      const result = await fixture.review({ verdict: 'rejected', note: '  explanation  ' });
      expect(result).toMatchObject({ status: true, message: 'تم رفض العذر', data: {
        status: 'rejected', reviewNote: 'explanation',
      } });
      expect(fixture.notify).toHaveBeenCalledWith(expect.objectContaining({
        title: 'لم يُقبل عذر الغياب', body: 'غياب 2026-09-27 — explanation',
      }));
    });

    it('closes a pending excuse as marked_present and keeps the person-specific response', async () => {
      const fixture = build(kind);
      const result = await fixture.markPresent(reviewer, '  school business  ');
      expect(result).toMatchObject({ status: true,
        message: kind === 'teacher' ? 'سُجِّل حضور المعلم لهذا اليوم وأُغلق العذر' : 'سُجِّل حضور الموظف لهذا اليوم وأُغلق العذر',
        data: { id: excuseId, status: 'marked_present', reviewNote: 'school business', reviewedAt: now },
      });
      expect(fixture.events).toEqual(['saved', 'notified']);
      expect(fixture.notify).toHaveBeenCalledWith(expect.objectContaining({
        title: 'سُجِّل حضورك', body: 'يوم 2026-09-27 مسجّل حضورًا لا غيابًا — school business',
      }));
    });

    it('rejects an invalid id before querying', async () => {
      const fixture = build(kind);
      await expect(fixture.review({ verdict: 'accepted' }, reviewer, 'not-an-id'))
        .rejects.toMatchObject({ status: 400, message: 'معرّف العذر غير صالح' });
      expect(fixture.findById).not.toHaveBeenCalled();
    });

    it('keeps the missing-excuse response', async () => {
      const fixture = build(kind, { missing: true });
      await expect(fixture.review({ verdict: 'accepted' }))
        .rejects.toMatchObject({ status: 404, message: 'العذر غير موجود' });
    });

    it.each(['review', 'markPresent'])('keeps the existing own-excuse policy for %s', async action => {
      const fixture = build(kind);
      const actor = { userId: personId, name: 'person' };
      const result = action === 'review'
        ? fixture.review({ verdict: 'accepted' }, actor) : fixture.markPresent(actor);
      if (kind === 'staff') {
        await expect(result).rejects.toMatchObject({ status: 403, message: 'لا يمكنك مراجعة عذر غيابك أو تسجيله بنفسك' });
        expect(fixture.save).not.toHaveBeenCalled();
      } else {
        await expect(result).resolves.toMatchObject({ status: true });
      }
    });

    it.each([undefined, ''])('keeps the username fallback when name is %p', async name => {
      const fixture = build(kind);
      await fixture.review({ verdict: 'accepted' }, { userId: reviewerId, name, username: 'fallback' });
      expect(fixture.excuse.reviewedByName).toBe(kind === 'staff' && name === undefined ? 'fallback' : '');
    });

    it('does not notify when saving fails', async () => {
      const failure = new Error('save failed');
      const fixture = build(kind, { saveError: failure });
      await expect(fixture.review({ verdict: 'accepted' })).rejects.toBe(failure);
      expect(fixture.notify).not.toHaveBeenCalled();
    });

    it('keeps a saved decision when notification fails', async () => {
      const fixture = build(kind, { notificationError: new Error('notification failed') });
      await expect(fixture.review({ verdict: 'accepted' })).resolves.toMatchObject({ status: true, data: { status: 'accepted' } });
      expect(fixture.save).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps the schema status values and their order', () => {
    expect(EXCUSE_STATUSES).toEqual(['pending', 'accepted', 'rejected', 'marked_present']);
  });

  it.each(['accepted', 'rejected', 'pending', 'marked_present'])('keeps DTO verdict and list validation for %s', async status => {
    const teacherReview = await validate(plainToInstance(ReviewAbsenceExcuseDto, { verdict: status }));
    const staffReview = await validate(plainToInstance(ReviewStaffAbsenceExcuseDto, { verdict: status }));
    expect(teacherReview.map(error => error.constraints)).toEqual(staffReview.map(error => error.constraints));
    expect(teacherReview.length).toBe(['accepted', 'rejected'].includes(status) ? 0 : 1);
    expect(await validate(plainToInstance(ListAbsenceExcusesDto, { status }))).toEqual([]);
    expect(await validate(plainToInstance(ListStaffAbsenceExcusesDto, { status }))).toEqual([]);
  });

  it('keeps the exact DTO validation messages', async () => {
    const constraints = async (type: new () => object, value: object) =>
      (await validate(plainToInstance(type, value))).map(error => error.constraints);
    for (const review of [ReviewAbsenceExcuseDto, ReviewStaffAbsenceExcuseDto]) {
      expect(await constraints(review, { verdict: 'pending' }))
        .toEqual([{ isIn: 'verdict must be one of the following values: accepted, rejected' }]);
    }
    for (const list of [ListAbsenceExcusesDto, ListStaffAbsenceExcusesDto]) {
      expect(await constraints(list, { status: 'missing' }))
        .toEqual([{ isIn: 'status must be one of the following values: pending, accepted, rejected, marked_present' }]);
    }
  });
});
