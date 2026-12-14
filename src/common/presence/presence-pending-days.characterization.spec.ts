import { Model, Types } from 'mongoose';
import { Admin } from '../../admin/schemas/admin.schema';
import { LeaveRequest } from '../../duty/schemas/leave-request.schema';
import { NotificationsService } from '../../notifications/notifications.service';
import { School } from '../../platform/schools/schemas/school.schema';
import { StaffAbsenceExcuse } from '../../staff-attendance/schemas/staff-absence-excuse.schema';
import { StaffAttendance } from '../../staff-attendance/schemas/staff-attendance.schema';
import { StaffAbsenceExcuseService } from '../../staff-attendance/staff-absence-excuse.service';
import { StaffAttendanceService } from '../../staff-attendance/staff-attendance.service';
import { TeacherAbsenceExcuse } from '../../teacher-attendance/schemas/teacher-absence-excuse.schema';
import { TeacherAttendance } from '../../teacher-attendance/schemas/teacher-attendance.schema';
import { TeacherAbsenceExcuseService } from '../../teacher-attendance/teacher-absence-excuse.service';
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
const utcDay = (date: string) => new Date(`${date}T00:00:00.000Z`);
const riyadhAt = (date: string, time: string) => new Date(`${date}T${time}:00+03:00`);

const defaultSchedule = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
].map((day) => ({
  day,
  isWorkingDay: !['friday', 'saturday'].includes(day),
  startTime: '07:00',
  endTime: '13:00',
}));

/**
 * Pins `pendingDays` for both absence-excuse services before sharing the
 * implementation (X-1d-a). Differences between teacher and staff are pinned
 * as they are today.
 */
describe('Pending absence days compatibility', () => {
  const schoolId = '6ab000000000000000000031';
  const personId = '6ab000000000000000000032';

  const baseSettings = (over: Fields = {}): Fields => ({
    teacherCheckInEnabled: true,
    staffCheckInEnabled: true,
    timezone: 'Asia/Riyadh',
    workSchedule: defaultSchedule,
    holidays: [],
    ...over,
  });

  interface Options {
    settings?: Fields | null;
    schoolMissing?: boolean;
    firstRecord?: string | null;
    attendance?: string[];
    excuses?: string[];
    plannedLeaves?: string[];
    personMissing?: boolean;
    hireDate?: string;
    createdAt?: string;
    workDays?: string[];
    staffWorkSchedule?: Fields[];
  }

  const inRange = (dates: string[], query: Fields) => {
    const range = query?.date as { $gte?: Date; $lte?: Date } | undefined;
    return dates
      .map((d) => utcDay(d))
      .filter((d) => (!range?.$gte || d >= range.$gte) && (!range?.$lte || d <= range.$lte))
      .map((date) => ({ date }));
  };

  const build = (kind: PersonType, options: Options = {}) => {
    const settings = options.settings === undefined ? baseSettings() : options.settings;
    const attendanceDates = options.attendance ?? ['2026-09-15'];
    const firstDate =
      options.firstRecord === undefined ? attendanceDates[0] ?? null : options.firstRecord;
    const excuseDates = options.excuses ?? [];
    const leaveDates = options.plannedLeaves ?? [];

    const attendanceFind = jest.fn((query: Fields) => chain(inRange(attendanceDates, query)));
    const attendanceFindOne = jest.fn(() =>
      chain(firstDate ? { date: utcDay(firstDate) } : null),
    );
    const excuseFind = jest.fn((query: Fields) => chain(inRange(excuseDates, query)));
    const leaveFind = jest.fn((query: Fields) =>
      chain(
        inRange(leaveDates, query).map((r) => ({
          teacherId: new Types.ObjectId(personId),
          date: r.date,
        })),
      ),
    );

    const personDoc = options.personMissing
      ? null
      : {
          _id: new Types.ObjectId(personId),
          hireDate: options.hireDate ? utcDay(options.hireDate) : undefined,
          createdAt: options.createdAt ? utcDay(options.createdAt) : undefined,
          workDays: options.workDays,
          workSchedule: options.staffWorkSchedule,
        };

    const schoolDoc = options.schoolMissing
      ? null
      : settings === null
        ? {}
        : { settings };

    const schools = { findById: jest.fn(() => chain(schoolDoc)) };

    if (kind === 'teacher') {
      const service = new TeacherAbsenceExcuseService(
        model<TeacherAbsenceExcuse>({ find: excuseFind }),
        model<TeacherAttendance>({ find: attendanceFind, findOne: attendanceFindOne }),
        model<Teacher>({ findById: jest.fn(() => chain(personDoc)) }),
        model<School>(schools),
        model<Admin>({}),
        {} as NotificationsService,
        undefined,
        model<LeaveRequest>({ find: leaveFind }),
      );
      return {
        attendanceFind,
        excuseFind,
        leaveFind,
        call: (
          user: { userId?: unknown; schoolId?: unknown } = { userId: personId, schoolId },
          days?: number,
          nowAt?: Date,
        ) => service.pendingDays(user, days, nowAt),
      };
    }

    const service = new StaffAbsenceExcuseService(
      model<StaffAbsenceExcuse>({ find: excuseFind }),
      model<StaffAttendance>({ find: attendanceFind, findOne: attendanceFindOne }),
      model<Admin>({ findById: jest.fn(() => chain(personDoc)) }),
      model<School>(schools),
      {} as StaffAttendanceService,
      {} as NotificationsService,
    );
    return {
      attendanceFind,
      excuseFind,
      leaveFind,
      call: (
        user: { userId?: unknown; schoolId?: unknown } = { userId: personId, schoolId },
        days?: number,
        nowAt?: Date,
      ) => service.pendingDays(user, days, nowAt),
    };
  };

  describe.each(['teacher', 'staff'] as const)('%s shared behaviour', (kind) => {
    it.each([undefined, '', 'not-an-object-id'])(
      'rejects invalid userId %p with 400',
      async (userId) => {
        const fixture = build(kind);
        await expect(fixture.call({ userId, schoolId })).rejects.toMatchObject({
          status: 400,
          message: 'حساب غير صالح',
        });
      },
    );

    it('returns empty list when person has never recorded attendance', async () => {
      const fixture = build(kind, { firstRecord: null, attendance: [] });
      const res = await fixture.call(undefined, 14, riyadhAt('2026-10-01', '14:00'));
      expect(res).toEqual({ status: true, message: 'لا توجد أيام غياب', data: [] });
      expect(fixture.attendanceFind).not.toHaveBeenCalled();
    });

    it('excludes weekends, holidays, attendance, excuses, and days before first check-in or window', async () => {
      // Thu 2026-10-01 14:00 Riyadh. Window 14 days = 2026-09-18..2026-10-01.
      // First record on 2026-09-20 (Sun). Holiday 2026-09-23..2026-09-24.
      // Present 2026-09-20, 2026-09-29. Excused 2026-09-30.
      // Remaining working days: 2026-09-21, 2026-09-22, 2026-09-27, 2026-09-28, 2026-10-01.
      const fixture = build(kind, {
        settings: baseSettings({
          holidays: [{ name: 'اليوم الوطني', startDate: '2026-09-23', endDate: '2026-09-24' }],
        }),
        firstRecord: '2026-09-20',
        attendance: ['2026-09-20', '2026-09-29'],
        excuses: ['2026-09-30'],
      });
      const res = await fixture.call(undefined, 14, riyadhAt('2026-10-01', '14:00'));
      expect(res).toEqual({
        status: true,
        message: 'أيام غياب بلا عذر',
        data: [
          { date: '2026-10-01' },
          { date: '2026-09-28' },
          { date: '2026-09-27' },
          { date: '2026-09-22' },
          { date: '2026-09-21' },
        ],
      });
    });

    it('respects the days lookback window when first check-in is older', async () => {
      // Thu 2026-10-01 14:00, days = 3 => 2026-09-29..2026-10-01
      const fixture = build(kind, {
        firstRecord: '2026-09-01',
        attendance: ['2026-09-01'],
      });
      const res = await fixture.call(undefined, 3, riyadhAt('2026-10-01', '14:00'));
      expect(res.data.map((r: { date: string }) => r.date)).toEqual([
        '2026-10-01',
        '2026-09-30',
        '2026-09-29',
      ]);
    });

    it('excludes today at 12:59 and includes today at exact 13:00 endTime', async () => {
      const fixture = build(kind, { firstRecord: '2026-09-30', attendance: ['2026-09-30'] });
      const beforeEnd = await fixture.call(undefined, 14, riyadhAt('2026-10-01', '12:59'));
      expect(beforeEnd.data).toEqual([]);

      const atEnd = await fixture.call(undefined, 14, riyadhAt('2026-10-01', '13:00'));
      expect(atEnd.data).toEqual([{ date: '2026-10-01' }]);
    });

    it('returns no-absence message when firstRecord is today and today has not ended', async () => {
      const fixture = build(kind, { firstRecord: '2026-10-01', attendance: ['2026-10-01'] });
      const res = await fixture.call(undefined, 14, riyadhAt('2026-10-01', '10:00'));
      expect(res).toEqual({ status: true, message: 'لا توجد أيام غياب', data: [] });
    });

    it('uses the school calendar day between 00:00 and 03:00 Riyadh', async () => {
      // 2026-09-30T22:00:00.000Z is 2026-10-01T01:00:00+03:00 (Thursday in Riyadh).
      // Wednesday 2026-09-30 has ended in Riyadh, while Thursday 2026-10-01 has just started.
      const fixture = build(kind, { firstRecord: '2026-09-29', attendance: ['2026-09-29'] });
      const res = await fixture.call(undefined, 14, new Date('2026-09-30T22:00:00.000Z'));
      expect(res.data).toEqual([{ date: '2026-09-30' }]);
    });

    it('works when the person document is missing and uses school schedule', async () => {
      const fixture = build(kind, {
        personMissing: true,
        firstRecord: '2026-09-29',
        attendance: ['2026-09-29'],
      });
      const res = await fixture.call(undefined, 14, riyadhAt('2026-10-01', '14:00'));
      expect(res.data).toEqual([{ date: '2026-10-01' }, { date: '2026-09-30' }]);
    });

    it('returns empty data with the pending header when every working day is covered', async () => {
      const fixture = build(kind, {
        firstRecord: '2026-09-30',
        attendance: ['2026-09-30'],
        excuses: ['2026-10-01'],
      });
      const res = await fixture.call(undefined, 14, riyadhAt('2026-10-01', '14:00'));
      expect(res).toEqual({ status: true, message: 'أيام غياب بلا عذر', data: [] });
    });
  });

  describe('teacher vs staff differences', () => {
    it('missing schoolId: teacher returns disabled empty list; staff throws 403', async () => {
      await expect(build('teacher').call({ userId: personId })).resolves.toEqual({
        status: true,
        message: 'تسجيل حضور المعلمين غير مفعّل في المدرسة',
        data: [],
      });
      await expect(build('staff').call({ userId: personId })).rejects.toMatchObject({
        status: 403,
        message: 'سياق المدرسة مطلوب',
      });
    });

    it('missing school settings: teacher returns disabled empty list; staff throws 404', async () => {
      await expect(build('teacher', { settings: null }).call()).resolves.toEqual({
        status: true,
        message: 'تسجيل حضور المعلمين غير مفعّل في المدرسة',
        data: [],
      });
      await expect(build('staff', { settings: null }).call()).rejects.toMatchObject({
        status: 404,
        message: 'لم يتم العثور على إعدادات المدرسة',
      });
    });

    it('reads its own checkInEnabled flag and returns its own disabled message', async () => {
      const teacher = build('teacher', {
        settings: baseSettings({ teacherCheckInEnabled: false, staffCheckInEnabled: true }),
      });
      await expect(teacher.call()).resolves.toEqual({
        status: true,
        message: 'تسجيل حضور المعلمين غير مفعّل في المدرسة',
        data: [],
      });

      const staff = build('staff', {
        settings: baseSettings({ teacherCheckInEnabled: true, staffCheckInEnabled: false }),
      });
      await expect(staff.call()).resolves.toEqual({
        status: true,
        message: 'تسجيل حضور الموظفين غير مفعّل في المدرسة',
        data: [],
      });
    });

    it('uses hireDate floor for teachers and createdAt floor for staff', async () => {
      const teacher = build('teacher', {
        firstRecord: '2026-09-20',
        attendance: ['2026-09-20'],
        hireDate: '2026-09-30',
        createdAt: '2026-09-20',
      });
      expect((await teacher.call(undefined, 14, riyadhAt('2026-10-01', '14:00'))).data).toEqual([
        { date: '2026-10-01' },
        { date: '2026-09-30' },
      ]);

      const staff = build('staff', {
        firstRecord: '2026-09-20',
        attendance: ['2026-09-20'],
        hireDate: '2026-09-20',
        createdAt: '2026-09-30',
      });
      expect((await staff.call(undefined, 14, riyadhAt('2026-10-01', '14:00'))).data).toEqual([
        { date: '2026-10-01' },
        { date: '2026-09-30' },
      ]);
    });

    it('uses Teacher.workDays for teachers and own workSchedule (including endTime) for staff', async () => {
      const teacher = build('teacher', {
        firstRecord: '2026-09-27',
        attendance: ['2026-09-27'],
        workDays: ['sunday', 'monday'],
      });
      // Sun 09-27 present; Mon 09-28 absent; Tue/Wed/Thu skipped by workDays.
      expect((await teacher.call(undefined, 14, riyadhAt('2026-10-01', '14:00'))).data).toEqual([
        { date: '2026-09-28' },
      ]);

      const staffWithSat = build('staff', {
        firstRecord: '2026-09-24',
        attendance: ['2026-09-24'],
        staffWorkSchedule: [
          { day: 'thursday', isWorkingDay: true, startTime: '06:00', endTime: '12:00' },
          { day: 'saturday', isWorkingDay: true, startTime: '06:00', endTime: '12:00' },
        ],
      });
      expect(
        (await staffWithSat.call(undefined, 14, riyadhAt('2026-10-01', '12:15'))).data.map(
          (r: { date: string }) => r.date,
        ),
      ).toEqual([
        '2026-10-01',
        '2026-09-30',
        '2026-09-29',
        '2026-09-28',
        '2026-09-27',
        '2026-09-26',
      ]);
    });

    it('excludes approved full-day planned absences for teachers only', async () => {
      const teacher = build('teacher', {
        firstRecord: '2026-09-29',
        attendance: ['2026-09-29'],
        plannedLeaves: ['2026-09-30'],
      });
      expect((await teacher.call(undefined, 14, riyadhAt('2026-10-01', '14:00'))).data).toEqual([
        { date: '2026-10-01' },
      ]);

      const staff = build('staff', {
        firstRecord: '2026-09-29',
        attendance: ['2026-09-29'],
        plannedLeaves: ['2026-09-30'],
      });
      expect((await staff.call(undefined, 14, riyadhAt('2026-10-01', '14:00'))).data).toEqual([
        { date: '2026-10-01' },
        { date: '2026-09-30' },
      ]);
      expect(staff.leaveFind).not.toHaveBeenCalled();
    });

    it('empty working days in range: teacher returns no-absence message and skips range queries; staff returns pending header', async () => {
      // At 10:00 on 2026-10-01 (before endTime), end = 2026-09-30.
      // With firstRecord = 2026-09-30 and holiday on 2026-09-30, start <= end and workingDays = [].
      const holidaySettings = baseSettings({
        holidays: [{ name: 'إجازة', startDate: '2026-09-30', endDate: '2026-09-30' }],
      });

      const teacher = build('teacher', {
        settings: holidaySettings,
        firstRecord: '2026-09-30',
        attendance: ['2026-09-30'],
      });
      await expect(teacher.call(undefined, 14, riyadhAt('2026-10-01', '10:00'))).resolves.toEqual({
        status: true,
        message: 'لا توجد أيام غياب',
        data: [],
      });
      expect(teacher.attendanceFind).not.toHaveBeenCalled();
      expect(teacher.excuseFind).not.toHaveBeenCalled();

      const staff = build('staff', {
        settings: holidaySettings,
        firstRecord: '2026-09-30',
        attendance: ['2026-09-30'],
      });
      await expect(staff.call(undefined, 14, riyadhAt('2026-10-01', '10:00'))).resolves.toEqual({
        status: true,
        message: 'أيام غياب بلا عذر',
        data: [],
      });
      expect(staff.attendanceFind).toHaveBeenCalledTimes(1);
      expect(staff.excuseFind).toHaveBeenCalledTimes(1);
    });
  });
});
