import { Model, Types } from 'mongoose';
import { Admin } from '../../admin/schemas/admin.schema';
import { LeaveRequest } from '../../duty/schemas/leave-request.schema';
import { NotificationsService } from '../../notifications/notifications.service';
import { School } from '../../platform/schools/schemas/school.schema';
import { StaffAttendance } from '../../staff-attendance/schemas/staff-attendance.schema';
import { StaffLeaveRequest } from '../../staff-attendance/schemas/staff-leave-request.schema';
import { StaffAttendanceService } from '../../staff-attendance/staff-attendance.service';
import { TeacherAttendance } from '../../teacher-attendance/schemas/teacher-attendance.schema';
import { TeacherAbsenceExcuseService } from '../../teacher-attendance/teacher-absence-excuse.service';
import { TeacherAttendanceService } from '../../teacher-attendance/teacher-attendance.service';
import { Teacher } from '../../teachers/schemas/teacher.schema';

type PersonType = 'teacher' | 'staff';
type Fields = Record<string, unknown>;

interface Chain<T> extends PromiseLike<T> {
  lean(): Chain<T>;
  exec(): Promise<T>;
  select(): Chain<T>;
  setOptions(): Chain<T>;
  sort(): Chain<T>;
}

const chain = <T>(value: T): Chain<T> => {
  const query: Chain<T> = {
    then: (ok, fail) => Promise.resolve(value).then(ok, fail),
    lean: () => query,
    exec: () => Promise.resolve(value),
    select: () => query,
    setOptions: () => query,
    sort: () => query,
  };
  return query;
};

const model = <T>(stub: object) => stub as unknown as Model<T>;

/**
 * Pins `pendingLateReason` and `submitLateReason` for both attendance services
 * before sharing their implementation (X-1d-b). Differences between teacher and
 * staff are pinned as they are today.
 */
describe('Late-reason submission and pending prompt compatibility', () => {
  const schoolId = '6ab000000000000000000041';
  const personId = '6ab000000000000000000042';
  const ownerId = '6ab000000000000000000043';
  const recordId = '6ab000000000000000000044';
  const checkInAt = new Date('2026-09-30T04:45:00.000Z');
  const daytimeNow = new Date('2026-09-30T07:00:00.000Z'); // 10:00 Riyadh, same UTC day

  beforeEach(() => jest.useFakeTimers().setSystemTime(daytimeNow));
  afterEach(() => jest.useRealTimers());

  interface Options {
    record?: Fields | null;
    settings?: Fields | null;
    schoolMissing?: boolean;
    notificationError?: Error;
    admins?: Fields[];
  }

  const build = (kind: PersonType, options: Options = {}) => {
    const events: string[] = [];
    const save = jest.fn(async () => {
      events.push('saved');
    });
    const record =
      options.record === null
        ? null
        : {
            _id: new Types.ObjectId(recordId),
            teacherId: new Types.ObjectId(personId),
            staffId: new Types.ObjectId(personId),
            name: 'أ. نورة',
            role: 'SUPERVISOR',
            date: new Date('2026-09-30T00:00:00.000Z'),
            checkInAt,
            lateMinutes: 15,
            lateReason: null as string | null,
            lateReasonAt: null as Date | null,
            lateReasonStatus: null as string | null,
            ...options.record,
            save,
          };

    let capturedQuery: Fields | undefined;
    const findOne = jest.fn((query: Fields) => {
      capturedQuery = query;
      return chain(record);
    });

    const settings = options.settings === undefined ? { timezone: 'Asia/Riyadh' } : options.settings;
    const schoolDoc = options.schoolMissing
      ? null
      : settings === null
        ? {}
        : { settings };
    const schools = { findById: jest.fn(() => chain(schoolDoc)) };

    const adminRows = options.admins ?? [
      { _id: new Types.ObjectId(ownerId), role: 'OWNER' },
      { _id: new Types.ObjectId(personId), role: 'SUPERVISOR' },
    ];
    const admins = { find: jest.fn(() => chain(adminRows)) };

    const notify = jest.fn(async (notice: Fields) => {
      void notice;
      events.push('notified');
      if (options.notificationError) throw options.notificationError;
    });
    const notifications = { notify } as unknown as NotificationsService;

    const user = { userId: personId, schoolId };

    if (kind === 'teacher') {
      const service = new TeacherAttendanceService(
        model<TeacherAttendance>({ findOne }),
        model<Teacher>({}),
        model<School>(schools),
        model<LeaveRequest>({}),
        model<Admin>(admins),
        notifications,
        {} as TeacherAbsenceExcuseService,
      );
      return {
        record,
        save,
        findOne,
        query: () => capturedQuery,
        notify,
        events,
        pending: (u: { userId?: unknown; schoolId?: unknown } = user) =>
          service.pendingLateReason(u),
        submit: (
          dto: { reason: string; date?: string },
          u: { userId?: unknown; schoolId?: unknown } = user,
        ) => service.submitLateReason(u, dto),
      };
    }

    const service = new StaffAttendanceService(
      model<StaffAttendance>({ findOne }),
      model<Admin>(admins),
      model<School>(schools),
      model<StaffLeaveRequest>({}),
      notifications,
    );
    return {
      record,
      save,
      findOne,
      query: () => capturedQuery,
      notify,
      events,
      pending: (u: { userId?: unknown; schoolId?: unknown } = user) =>
        service.pendingLateReason(u),
      submit: (
        dto: { reason: string; date?: string },
        u: { userId?: unknown; schoolId?: unknown } = user,
      ) => service.submitLateReason(u, dto),
    };
  };

  describe.each(['teacher', 'staff'] as const)('%s shared behaviour', (kind) => {
    it('pendingLateReason returns pending: false when no record matches', async () => {
      const fixture = build(kind, { record: null });
      await expect(fixture.pending()).resolves.toEqual({
        status: true,
        data: { pending: false },
      });
    });

    it('pendingLateReason returns today payload and 7-day window query', async () => {
      const fixture = build(kind);
      const res = await fixture.pending();
      expect(res).toEqual({
        status: true,
        data: {
          pending: true,
          attendanceId: recordId,
          date: '2026-09-30',
          isToday: true,
          lateMinutes: 15,
          checkInAt,
        },
      });
      const q = fixture.query() as {
        date: { $gte: Date; $lte: Date };
        lateMinutes: unknown;
        lateReason: unknown;
      };
      expect(q.date.$lte.toISOString()).toBe('2026-09-30T00:00:00.000Z');
      expect(q.date.$gte.toISOString()).toBe('2026-09-23T00:00:00.000Z');
      expect(q.lateMinutes).toEqual({ $gt: 0 });
      expect(q.lateReason).toBeNull();
    });

    it('pendingLateReason marks an older record in the window as isToday: false', async () => {
      const fixture = build(kind, {
        record: { date: new Date('2026-09-28T00:00:00.000Z'), lateMinutes: 9 },
      });
      const res = await fixture.pending();
      expect(res).toMatchObject({
        status: true,
        data: {
          pending: true,
          date: '2026-09-28',
          isToday: false,
          lateMinutes: 9,
        },
      });
    });

    it('submitLateReason throws 404 when no attendance record exists for that date', async () => {
      const fixture = build(kind, { record: null });
      await expect(fixture.submit({ reason: 'ازدحام', date: '2026-09-30' })).rejects.toMatchObject({
        status: 404,
        message: 'لا يوجد سجل حضور لك في هذا التاريخ',
      });
    });

    it('submitLateReason throws 400 when lateMinutes is 0 or null', async () => {
      const zero = build(kind, { record: { lateMinutes: 0 } });
      await expect(zero.submit({ reason: 'ازدحام', date: '2026-09-30' })).rejects.toMatchObject({
        status: 400,
        message: 'لا يوجد تأخير مسجل في هذا اليوم',
      });
      expect(zero.save).not.toHaveBeenCalled();

      const missing = build(kind, { record: { lateMinutes: null } });
      await expect(missing.submit({ reason: 'ازدحام', date: '2026-09-30' })).rejects.toMatchObject({
        status: 400,
        message: 'لا يوجد تأخير مسجل في هذا اليوم',
      });
    });

    it('submitLateReason throws 409 when a reason was already submitted', async () => {
      const fixture = build(kind, { record: { lateReason: 'سبب سابق' } });
      await expect(fixture.submit({ reason: 'ازدحام', date: '2026-09-30' })).rejects.toMatchObject({
        status: 409,
        message: 'تم إرسال سبب التأخير لهذا اليوم بالفعل',
      });
      expect(fixture.save).not.toHaveBeenCalled();
      expect(fixture.notify).not.toHaveBeenCalled();
    });

    it('submitLateReason trims reason, stamps pending status, saves before notifying, and returns response', async () => {
      const fixture = build(kind);
      const res = await fixture.submit({ reason: '  ازدحام مروري  ', date: '2026-09-30' });
      expect(fixture.record).toMatchObject({
        lateReason: 'ازدحام مروري',
        lateReasonStatus: 'pending',
        lateReasonAt: daytimeNow,
      });
      expect(fixture.events).toEqual(['saved', 'notified', 'notified'].slice(0, fixture.events.length));
      expect(fixture.events[0]).toBe('saved');
      expect(res).toEqual({
        status: true,
        message: 'تم إرسال سبب التأخير إلى إدارة المدرسة',
        data: {
          attendanceId: recordId,
          date: '2026-09-30',
          lateMinutes: 15,
          lateReason: 'ازدحام مروري',
          lateReasonAt: daytimeNow,
        },
      });
    });
  });

  describe('teacher vs staff differences', () => {
    it('00:00–03:00 Riyadh: both teacher and staff use the school calendar day (FIX-1)', async () => {
      // 2026-09-30T22:30:00.000Z is 2026-10-01T01:30:00+03:00 (next day in Riyadh).
      jest.setSystemTime(new Date('2026-09-30T22:30:00.000Z'));

      const teacherPending = build('teacher', {
        record: { date: new Date('2026-09-30T00:00:00.000Z') },
      });
      const teacherPendingRes = await teacherPending.pending();
      expect((teacherPending.query() as { date: { $lte: Date } }).date.$lte.toISOString()).toBe(
        '2026-10-01T00:00:00.000Z',
      );
      expect(teacherPendingRes.data).toMatchObject({ date: '2026-09-30', isToday: false });

      const staffPending = build('staff', {
        record: { date: new Date('2026-09-30T00:00:00.000Z') },
      });
      const staffPendingRes = await staffPending.pending();
      expect((staffPending.query() as { date: { $lte: Date } }).date.$lte.toISOString()).toBe(
        '2026-10-01T00:00:00.000Z',
      );
      expect(staffPendingRes.data).toMatchObject({ date: '2026-09-30', isToday: false });

      const teacherSubmit = build('teacher');
      await teacherSubmit.submit({ reason: 'ازدحام' });
      expect((teacherSubmit.query() as { date: Date }).date.toISOString()).toBe(
        '2026-10-01T00:00:00.000Z',
      );

      const staffSubmit = build('staff');
      await staffSubmit.submit({ reason: 'ازدحام' });
      expect((staffSubmit.query() as { date: Date }).date.toISOString()).toBe(
        '2026-10-01T00:00:00.000Z',
      );
    });

    it('missing schoolId / settings: teacher ignores it; staff throws 403 / 404', async () => {
      await expect(build('teacher', { record: null }).pending({ userId: personId })).resolves.toEqual({
        status: true,
        data: { pending: false },
      });
      await expect(build('staff', { record: null }).pending({ userId: personId })).rejects.toMatchObject({
        status: 403,
        message: 'سياق المدرسة مطلوب',
      });
      await expect(build('staff', { schoolMissing: true }).pending()).rejects.toMatchObject({
        status: 404,
        message: 'لم يتم العثور على إعدادات المدرسة',
      });
    });

    it('teacher pendingLateReason tolerates undefined record.date via normalizeDate', async () => {
      const fixture = build('teacher', { record: { date: undefined } });
      await expect(fixture.pending()).resolves.toMatchObject({
        status: true,
        data: { pending: true, date: '2026-09-30', isToday: true },
      });
    });

    it('staff validates dto.date format while teacher normalizes any parsable date', async () => {
      const staff = build('staff');
      await expect(staff.submit({ reason: 'ازدحام', date: '2026-02-30' })).rejects.toMatchObject({
        status: 400,
        message: 'التاريخ يجب أن يكون يومًا صالحًا بصيغة YYYY-MM-DD',
      });

      const teacher = build('teacher');
      await teacher.submit({ reason: 'ازدحام', date: '2026-09-30T09:00:00.000Z' });
      expect((teacher.query() as { date: Date }).date.toISOString()).toBe(
        '2026-09-30T00:00:00.000Z',
      );
    });

    it('notification payloads, fallback names, and recipient exclusion differ', async () => {
      const teacher = build('teacher', { record: { name: '' } });
      await teacher.submit({ reason: 'ازدحام', date: '2026-09-30' });
      expect(teacher.notify).toHaveBeenCalledTimes(2);
      expect(teacher.notify).toHaveBeenCalledWith({
        recipientId: ownerId,
        type: 'late_reason_submitted',
        title: 'سبب تأخير المعلم',
        body: '2026-09-30 · تأخر 15 دقيقة — ازدحام',
        data: {
          attendanceId: recordId,
          teacherId: personId,
          teacherName: 'المعلم',
          date: '2026-09-30',
          lateMinutes: 15,
          reason: 'ازدحام',
          hasReason: true,
        },
      });
      // Teacher flow does not pass exclude to schoolAdminIds.
      expect(teacher.notify.mock.calls.map((c) => c[0].recipientId)).toContain(personId);

      const staff = build('staff', { record: { name: '' } });
      await staff.submit({ reason: 'ازدحام', date: '2026-09-30' });
      expect(staff.notify).toHaveBeenCalledTimes(1);
      expect(staff.notify).toHaveBeenCalledWith({
        recipientId: ownerId,
        type: 'staff_late_reason_submitted',
        title: 'سبب تأخير الموظف',
        body: '2026-09-30 · تأخر 15 دقيقة — ازدحام',
        data: {
          attendanceId: recordId,
          staffId: personId,
          staffName: 'الموظف',
          role: 'SUPERVISOR',
          date: '2026-09-30',
          lateMinutes: 15,
          reason: 'ازدحام',
          hasReason: true,
        },
      });
    });

    it('bug: teacher submitLateReason throws after saving when admin notification fails; staff logs and succeeds', async () => {
      const teacher = build('teacher', { notificationError: new Error('push down') });
      await expect(teacher.submit({ reason: 'ازدحام', date: '2026-09-30' })).rejects.toThrow(
        'push down',
      );
      expect(teacher.save).toHaveBeenCalledTimes(1);
      expect(teacher.record?.lateReason).toBe('ازدحام');

      const staff = build('staff', { notificationError: new Error('push down') });
      await expect(staff.submit({ reason: 'ازدحام', date: '2026-09-30' })).resolves.toMatchObject({
        status: true,
        message: 'تم إرسال سبب التأخير إلى إدارة المدرسة',
      });
      expect(staff.save).toHaveBeenCalledTimes(1);
      expect(staff.record?.lateReason).toBe('ازدحام');
    });
  });
});
