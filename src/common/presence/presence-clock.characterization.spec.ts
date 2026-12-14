import { HttpException } from '@nestjs/common';
import { Model, Types } from 'mongoose';
import { Admin } from '../../admin/schemas/admin.schema';
import { calculateHaversineDistance } from '../../attendance/attendance.utils';
import { LeaveRequest } from '../../duty/schemas/leave-request.schema';
import { NotificationsService } from '../../notifications/notifications.service';
import { School } from '../../platform/schools/schemas/school.schema';
import { RemoteLearningService } from '../../remote-learning/remote-learning.service';
import { StaffAttendance } from '../../staff-attendance/schemas/staff-attendance.schema';
import { StaffLeaveRequest } from '../../staff-attendance/schemas/staff-leave-request.schema';
import { StaffAttendanceService } from '../../staff-attendance/staff-attendance.service';
import { TeacherAttendance } from '../../teacher-attendance/schemas/teacher-attendance.schema';
import { TeacherAbsenceExcuseService } from '../../teacher-attendance/teacher-absence-excuse.service';
import { TeacherAttendanceService } from '../../teacher-attendance/teacher-attendance.service';
import { Teacher } from '../../teachers/schemas/teacher.schema';

type PersonType = 'teacher' | 'staff';
type Fields = Record<string, unknown>;
interface Coordinates { lat: number; lng: number; mockLocationSuspected?: boolean }

/** A mongoose query stand-in: every chain step returns itself; awaiting it yields the value. */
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
 * Pins check-in, check-out, return from leave, manual entry and correction for
 * both attendance services before they share one implementation (X-1c).
 * Differences between teacher and staff are pinned as they are today.
 */
describe('Check-in and check-out compatibility', () => {
  const schoolId = '6ab000000000000000000021';
  const personId = '6ab000000000000000000022';
  const managerId = '6ab000000000000000000023';
  const ownerId = '6ab000000000000000000024';
  const recordId = '6ab000000000000000000025';
  const leaveId = '6ab000000000000000000026';
  const now = new Date('2026-12-14T05:20:00.000Z'); // Monday 08:20 Riyadh
  const today = new Date('2026-12-14T00:00:00.000Z');
  const onSite = { lat: 24.7136, lng: 46.6753 };
  const offSite = { lat: 21.5, lng: 39.2 };
  const schoolIp = '203.0.113.5';
  const req = { ip: schoolIp, headers: {} };
  const monday = { day: 'monday', isWorkingDay: true, startTime: '07:00', endTime: '14:00' };
  const outside = (distance: number) => `الموقع الشبكي والإحداثيات خارج نطاق المدرسة (المسافة: ${distance} متر)`;

  beforeEach(() => jest.useFakeTimers().setSystemTime(now));
  afterEach(() => jest.useRealTimers());

  const settingsWith = (over: Fields = {}): Fields => ({
    teacherCheckInEnabled: true,
    staffCheckInEnabled: true,
    location: onSite,
    checkInRadiusMeters: 150,
    schoolNetworkIps: [],
    timezone: 'Asia/Riyadh',
    workSchedule: [monday],
    ...over,
  });

  interface Options {
    settings?: Fields | null;
    record?: Fields | null;
    recordAfterRace?: Fields | null;
    leave?: Fields | null;
    remote?: boolean;
    updated?: Fields | null;
    notificationError?: Error;
    teacherName?: string;
  }

  const teacherFixture = (options: Options = {}) => {
    const settings = options.settings === undefined ? settingsWith() : options.settings;
    const attendance = {
      findOne: jest.fn(() => chain(options.record ?? null)),
      findById: jest.fn(() => chain(options.record ?? null)),
      create: jest.fn(async (payload: Fields) => ({ ...payload, _id: new Types.ObjectId(recordId) })),
    };
    const teachers = { findById: jest.fn(() => chain({ _id: personId, name: options.teacherName ?? 'أ. سارة' })) };
    const schools = { findById: jest.fn(() => chain(settings === null ? null : { settings })) };
    const leaves = { findOne: jest.fn(() => chain(options.leave ?? null)) };
    const admins = { find: jest.fn(() => chain([{ _id: ownerId, role: 'OWNER' }, { _id: personId, role: 'OWNER' }])) };
    const notify = jest.fn(async (notice: Fields) => {
      void notice;
      if (options.notificationError) throw options.notificationError;
    });
    const remote = { isRemoteDayForTeacher: jest.fn(async () => options.remote ?? false) };
    const service = new TeacherAttendanceService(
      model<TeacherAttendance>(attendance), model<Teacher>(teachers), model<School>(schools),
      model<LeaveRequest>(leaves), model<Admin>(admins), { notify } as unknown as NotificationsService,
      {} as TeacherAbsenceExcuseService, undefined, remote as unknown as RemoteLearningService,
    );
    return { service, attendance, leaves, notify, remote };
  };

  const staffFixture = (options: Options = {}) => {
    const settings = options.settings === undefined ? settingsWith() : options.settings;
    const person = { _id: new Types.ObjectId(personId), username: 'bushra', fullName: 'أ. بشرى', role: 'SUPERVISOR' };
    const findOne = jest.fn(() => chain(options.record ?? null));
    if (options.recordAfterRace !== undefined) {
      findOne.mockReturnValueOnce(chain(options.record ?? null)).mockReturnValueOnce(chain(options.recordAfterRace));
    }
    const records = {
      findOne,
      create: jest.fn(async (payload: Fields) => {
        const stored = { ...payload, _id: new Types.ObjectId(recordId) };
        return { ...stored, toObject: () => stored };
      }),
      findOneAndUpdate: jest.fn(() => chain(options.updated === undefined ? { updated: true } : options.updated)),
      updateOne: jest.fn(async () => ({ modifiedCount: 1 })),
    };
    const admins = {
      findOne: jest.fn(() => chain(person)),
      findById: jest.fn(() => chain({ workSchedule: [] })),
      find: jest.fn(() => chain([{ _id: ownerId, role: 'OWNER' }, { _id: personId, role: 'SUPERVISOR' }])),
    };
    const schools = { findById: jest.fn(() => chain(settings === null ? null : { settings })) };
    const leaves = { findOne: jest.fn(() => chain(options.leave ?? null)) };
    const notify = jest.fn(async (notice: Fields) => {
      void notice;
      if (options.notificationError) throw options.notificationError;
    });
    const service = new StaffAttendanceService(
      model<StaffAttendance>(records), model<Admin>(admins), model<School>(schools),
      model<StaffLeaveRequest>(leaves), { notify } as unknown as NotificationsService,
    );
    return { service, records, leaves, notify, person };
  };

  const self = { userId: personId, schoolId, role: 'SUPERVISOR', name: 'self' };
  const manager = { userId: managerId, schoolId, role: 'MANAGER', name: 'manager' };

  const act = (kind: PersonType, action: 'checkIn' | 'checkOut' | 'returnFromLeave', options: Options = {}, at: Coordinates = onSite, request: object = req) => {
    if (kind === 'teacher') {
      const fixture = teacherFixture(options);
      return { fixture, result: fixture.service[action]({ ...self, role: 'TEACHER' }, at, request) };
    }
    const fixture = staffFixture(options);
    return { fixture, result: fixture.service[action](self, at, request) };
  };

  const openRecord = (over: Fields = {}): Fields => ({
    _id: new Types.ObjectId(recordId), teacherId: new Types.ObjectId(personId), staffId: new Types.ObjectId(personId),
    name: 'person', date: today, checkInAt: new Date('2026-12-14T04:20:00.000Z'), checkOutAt: null,
    expectedWorkMinutes: 420, lateMinutes: 80, save: jest.fn(async () => undefined), ...over,
  });

  describe.each(['teacher', 'staff'] as const)('%s readiness and site checks', kind => {
    const actions = ['checkIn', 'checkOut', 'returnFromLeave'] as const;

    it.each(actions)('%s keeps the disabled-check-in response', async action => {
      const flag = kind === 'teacher' ? 'teacherCheckInEnabled' : 'staffCheckInEnabled';
      const { result } = act(kind, action, { settings: settingsWith({ [flag]: false }) });
      await expect(result).rejects.toMatchObject({
        status: 400,
        message: kind === 'teacher' ? 'التسجيل الذاتي غير مفعّل' : 'التسجيل الذاتي للإداريين والمشرفين غير مفعّل',
      });
    });

    it.each(actions)('%s keeps the missing-location response', async action => {
      const { result } = act(kind, action, { settings: settingsWith({ location: null }) });
      await expect(result).rejects.toMatchObject({ status: 400, message: 'لم يتم تحديد موقع المدرسة بعد' });
    });

    it.each(actions)('%s keeps the missing-settings response', async action => {
      const { result } = act(kind, action, { settings: null });
      await expect(result).rejects.toMatchObject({
        status: kind === 'teacher' ? 400 : 404, message: 'لم يتم العثور على إعدادات المدرسة',
      });
    });

    it.each(actions)('%s refuses a stored school location with NaN without saving (FIX-4a)', async action => {
      const record = openRecord();
      const leave = { _id: new Types.ObjectId(leaveId), status: 'approved', returnedAt: null, save: jest.fn(async () => undefined) };
      const { result, fixture } = act(kind, action, {
        settings: settingsWith({ location: { lat: Number.NaN, lng: 46.7 }, schoolNetworkIps: [schoolIp] }),
        record: action === 'checkIn' ? null : record,
        leave,
      });
      await expect(result).rejects.toMatchObject({ status: 400, message: 'لم يتم تحديد موقع المدرسة بعد' });
      expect(record.save).not.toHaveBeenCalled();
      expect(leave.save).not.toHaveBeenCalled();
      if ('attendance' in fixture) expect(fixture.attendance.create).not.toHaveBeenCalled();
      if ('records' in fixture) {
        expect(fixture.records.create).not.toHaveBeenCalled();
        expect(fixture.records.findOneAndUpdate).not.toHaveBeenCalled();
      }
    });

    it('accepts a check-in exactly at the radius and refuses one metre inside it', async () => {
      const near = { lat: 24.7146, lng: 46.6753 };
      const distance = calculateHaversineDistance(near, onSite);
      const atEdge = act(kind, 'checkIn', { settings: settingsWith({ checkInRadiusMeters: distance }) }, near);
      await expect(atEdge.result).resolves.toMatchObject({ status: true });
      const beyond = act(kind, 'checkIn', { settings: settingsWith({ checkInRadiusMeters: distance - 1 }) }, near);
      await expect(beyond.result).rejects.toMatchObject({ status: 403, message: outside(distance) });
    });

    it.each([0, undefined])('uses a 150 metre radius when the setting is %p', async radius => {
      const within = { lat: onSite.lat + 0.0013, lng: onSite.lng };
      const beyond = { lat: onSite.lat + 0.0014, lng: onSite.lng };
      expect(calculateHaversineDistance(within, onSite)).toBeLessThanOrEqual(150);
      expect(calculateHaversineDistance(beyond, onSite)).toBeGreaterThan(150);
      await expect(act(kind, 'checkIn', { settings: settingsWith({ checkInRadiusMeters: radius }) }, within).result)
        .resolves.toMatchObject({ status: true });
      await expect(act(kind, 'checkIn', { settings: settingsWith({ checkInRadiusMeters: radius }) }, beyond).result)
        .rejects.toMatchObject({ status: 403 });
    });

    it.each(actions)('%s refuses off site with the distance in the message', async action => {
      const leave = action === 'returnFromLeave' ? { _id: leaveId, status: 'approved', leaveAt: '10:00', save: jest.fn() } : null;
      const record = action === 'checkOut' ? openRecord() : null;
      const { result } = act(kind, action, { leave, record }, offSite);
      await expect(result).rejects.toMatchObject({ status: 403, message: outside(calculateHaversineDistance(offSite, onSite)) });
    });

    it('accepts the school network alone and records which check passed', async () => {
      const options = { settings: settingsWith({ schoolNetworkIps: [schoolIp] }) };
      let payload: Fields;
      if (kind === 'teacher') {
        const fixture = teacherFixture(options);
        await fixture.service.checkIn({ ...self, role: 'TEACHER' }, offSite, req);
        payload = fixture.attendance.create.mock.calls[0][0];
      } else {
        const fixture = staffFixture(options);
        await fixture.service.checkIn(self, offSite, req);
        payload = fixture.records.create.mock.calls[0][0];
      }
      expect(payload).toMatchObject({
        distanceMeters: calculateHaversineDistance(offSite, onSite), verification: { gps: false, network: true },
      });
    });

    it('keeps the order of the duplicate and location checks', async () => {
      const { result } = act(kind, 'checkIn', { record: openRecord() }, offSite);
      await expect(result).rejects.toMatchObject({ status: kind === 'teacher' ? 409 : 403 });
    });
  });

  describe('remote-learning days', () => {
    it('let a teacher check in and out from home, but not return from leave', async () => {
      const checkIn = teacherFixture({ remote: true });
      await checkIn.service.checkIn({ ...self, role: 'TEACHER' }, offSite, req);
      expect(checkIn.remote.isRemoteDayForTeacher).toHaveBeenCalledWith(personId, today);
      expect(checkIn.attendance.create.mock.calls[0][0]).toMatchObject({
        method: 'remote', verification: { gps: false, network: false },
      });

      const checkOut = teacherFixture({ remote: true, record: openRecord() });
      await expect(checkOut.service.checkOut({ ...self, role: 'TEACHER' }, offSite, req)).resolves.toMatchObject({ status: true });

      const back = teacherFixture({ remote: true, leave: { _id: leaveId, status: 'approved', save: jest.fn() } });
      await expect(back.service.returnFromLeave({ ...self, role: 'TEACHER' }, offSite, req)).rejects.toMatchObject({ status: 403 });
      expect(back.remote.isRemoteDayForTeacher).not.toHaveBeenCalled();
    });

    it('are not consulted when the site check passes', async () => {
      const fixture = teacherFixture({ remote: true });
      await fixture.service.checkIn({ ...self, role: 'TEACHER' }, onSite, req);
      expect(fixture.remote.isRemoteDayForTeacher).not.toHaveBeenCalled();
      expect(fixture.attendance.create.mock.calls[0][0]).toMatchObject({ method: 'location' });
    });
  });

  describe('checking in', () => {
    it('keeps the teacher record and response', async () => {
      const fixture = teacherFixture();
      const result = await fixture.service.checkIn({ ...self, role: 'TEACHER' }, { ...onSite, mockLocationSuspected: true }, req);
      expect(fixture.attendance.create).toHaveBeenCalledWith({
        teacherId: new Types.ObjectId(personId), date: today, checkInAt: now, lateMinutes: 80,
        expectedWorkMinutes: 420, isWorkingDay: true, method: 'location', coordinates: onSite,
        distanceMeters: 0, verification: { gps: true, network: false }, mockLocationSuspected: true,
        recordedBy: null, notes: '', name: 'أ. سارة',
      });
      expect(result).toEqual({ status: true, message: 'تم تسجيل حضورك', data: {
        checkInAt: now, lateMinutes: 80, lateReasonRequired: true, isWorkingDay: true,
        expectedWorkMinutes: 420, distanceMeters: 0, verification: { gps: true, network: false },
      } });
      expect(fixture.notify.mock.calls.map(([notice]: Fields[]) => notice.type).sort())
        .toEqual(['late_reason_required', 'teacher_late', 'teacher_late']);
    });

    it('keeps the staff record and response', async () => {
      const fixture = staffFixture();
      const result = await fixture.service.checkIn(self, onSite, req);
      const stored = {
        schoolId: new Types.ObjectId(schoolId), staffId: fixture.person._id, date: today, name: 'أ. بشرى',
        role: 'SUPERVISOR', checkInAt: now, method: 'location', coordinates: onSite, distanceMeters: 0,
        verification: { gps: true, network: false }, mockLocationSuspected: false, lateMinutes: 80,
        expectedWorkMinutes: 420, isWorkingDay: true,
      };
      expect(fixture.records.create).toHaveBeenCalledWith(stored);
      expect(result).toEqual({ status: true, message: 'تم تسجيل حضورك', data: {
        ...stored, _id: new Types.ObjectId(recordId), lateReasonRequired: true,
      } });
      expect(fixture.notify).not.toHaveBeenCalled();
    });

    it.each([
      ['no schedule', [], { lateMinutes: null, expectedWorkMinutes: null, isWorkingDay: true }],
      ['a day off', [{ ...monday, isWorkingDay: false }], { lateMinutes: null, expectedWorkMinutes: null, isWorkingDay: false }],
      ['an on-time arrival', [{ ...monday, startTime: '08:30' }], { lateMinutes: 0, expectedWorkMinutes: 330, isWorkingDay: true }],
    ])('keeps the arrival figures for %s', async (_label, workSchedule, figures) => {
      const teacher = teacherFixture({ settings: settingsWith({ workSchedule }) });
      const teacherResult = await teacher.service.checkIn({ ...self, role: 'TEACHER' }, onSite, req);
      expect(teacher.attendance.create.mock.calls[0][0]).toMatchObject(figures);
      expect(teacherResult.data.lateReasonRequired).toBe(false);

      const staff = staffFixture({ settings: settingsWith({ workSchedule }) });
      const staffResult = await staff.service.checkIn(self, onSite, req);
      expect(staff.records.create.mock.calls[0][0]).toMatchObject(figures);
      expect(staffResult.data.lateReasonRequired).toBe(false);
    });

    it('keeps both duplicate check-in responses', async () => {
      const record = openRecord({ distanceMeters: 4, verification: { gps: true, network: false } });
      const teacher = teacherFixture({ record });
      const teacherError = await teacher.service.checkIn({ ...self, role: 'TEACHER' }, onSite, req).catch((error: HttpException) => error);
      expect((teacherError as HttpException).getStatus()).toBe(409);
      expect((teacherError as HttpException).getResponse()).toEqual({ status: false, message: 'تم تسجيل حضورك اليوم بالفعل', data: {
        alreadyCheckedIn: true, checkInAt: record.checkInAt, distanceMeters: 4, verification: { gps: true, network: false },
      } });

      const staff = staffFixture({ record });
      const staffError = await staff.service.checkIn(self, onSite, req).catch((error: HttpException) => error);
      expect((staffError as HttpException).getStatus()).toBe(409);
      expect((staffError as HttpException).getResponse()).toEqual({
        message: 'تم تسجيل الحضور لهذا اليوم بالفعل', data: { alreadyCheckedIn: true, record },
      });
    });
  });

  describe('checking out', () => {
    const approvedEarlyLeave = { _id: leaveId, status: 'approved', leaveAt: '08:00' };

    it.each([null, approvedEarlyLeave])('keeps the teacher record and response with leave %p', async leave => {
      const record = openRecord();
      const fixture = teacherFixture({ record, leave });
      const result = await fixture.service.checkOut({ ...self, role: 'TEACHER' }, { ...onSite, mockLocationSuspected: true }, req);
      const approval = { earlyLeaveApproved: leave !== null, approvedLeaveAt: leave ? '08:00' : null };
      expect(record).toMatchObject({
        checkOutAt: now, earlyLeaveMinutes: 340, ...approval, checkOutMethod: 'location',
        checkOutCoordinates: onSite, checkOutDistanceMeters: 0, checkOutVerification: { gps: true, network: false },
        checkOutMockLocationSuspected: true, workMinutes: 60,
      });
      expect(record.save).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ status: true, message: 'تم تسجيل انصرافك', data: {
        checkInAt: record.checkInAt, checkOutAt: now, workMinutes: 60, expectedWorkMinutes: 420,
        earlyLeaveMinutes: 340, ...approval, distanceMeters: 0, verification: { gps: true, network: false },
      } });
    });

    it.each([null, approvedEarlyLeave])('keeps the staff update and response with leave %p', async leave => {
      const record = openRecord();
      const fixture = staffFixture({ record, leave });
      const result = await fixture.service.checkOut(self, onSite, req);
      expect(fixture.records.findOneAndUpdate).toHaveBeenCalledWith(
        { schoolId: new Types.ObjectId(schoolId), staffId: fixture.person._id, date: today, _id: record._id, checkOutAt: null },
        { $set: {
          checkOutAt: now, checkOutMethod: 'location', checkOutCoordinates: onSite, checkOutDistanceMeters: 0,
          checkOutVerification: { gps: true, network: false }, checkOutMockLocationSuspected: false,
          workMinutes: 60, earlyLeaveMinutes: 340, earlyLeaveApproved: leave !== null, approvedLeaveAt: leave ? '08:00' : null,
        } },
        { new: true, runValidators: true },
      );
      expect(result).toEqual({ status: true, message: 'تم تسجيل انصرافك', data: { updated: true } });
    });

    it('refuses a check-out 20 seconds before the check-in on both sides without storing -0 (FIX-4b)', async () => {
      const soon = new Date(now.getTime() + 20_000);
      const teacher = openRecord({ checkInAt: soon });
      await expect(teacherFixture({ record: teacher }).service.checkOut({ ...self, role: 'TEACHER' }, onSite, req))
        .rejects.toMatchObject({ status: 400, message: 'وقت الانصراف لا يمكن أن يسبق وقت الحضور' });
      expect(teacher.save).not.toHaveBeenCalled();
      expect(teacher.workMinutes).toBeUndefined();

      await expect(staffFixture({ record: openRecord({ checkInAt: soon }) }).service.checkOut(self, onSite, req))
        .rejects.toMatchObject({ status: 400, message: 'وقت الانصراف لا يمكن أن يسبق وقت الحضور' });
    });

    it('refuses a check-out a minute or more before the check-in, on both sides', async () => {
      const later = new Date(now.getTime() + 120_000);
      const teacher = openRecord({ checkInAt: later });
      await expect(teacherFixture({ record: teacher }).service.checkOut({ ...self, role: 'TEACHER' }, onSite, req))
        .rejects.toMatchObject({ status: 400, message: 'وقت الانصراف لا يمكن أن يسبق وقت الحضور' });
      expect(teacher.save).not.toHaveBeenCalled();
      const staff = staffFixture({ record: openRecord({ checkInAt: later }) });
      await expect(staff.service.checkOut(self, onSite, req))
        .rejects.toMatchObject({ status: 400, message: 'وقت الانصراف لا يمكن أن يسبق وقت الحضور' });
      expect(staff.records.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it.each(['teacher', 'staff'] as const)('%s keeps the no-check-in response', async kind => {
      await expect(act(kind, 'checkOut', { record: null }).result)
        .rejects.toMatchObject({ status: 400, message: 'لا يوجد تسجيل حضور لك اليوم' });
    });

    it('keeps both duplicate check-out responses', async () => {
      const record = openRecord({ checkOutAt: new Date('2026-12-14T05:00:00.000Z'), workMinutes: 40 });
      const teacherError = await teacherFixture({ record }).service.checkOut({ ...self, role: 'TEACHER' }, onSite, req)
        .catch((error: HttpException) => error);
      expect((teacherError as HttpException).getResponse()).toEqual({ status: false, message: 'تم تسجيل انصرافك اليوم بالفعل', data: {
        alreadyCheckedOut: true, checkOutAt: record.checkOutAt, workMinutes: 40,
      } });
      const staffError = await staffFixture({ record }).service.checkOut(self, onSite, req).catch((error: HttpException) => error);
      expect((staffError as HttpException).getStatus()).toBe(409);
      expect((staffError as HttpException).getResponse()).toEqual({
        message: 'تم تسجيل الانصراف لهذا اليوم بالفعل', data: { alreadyCheckedOut: true, record },
      });
    });

    it('keeps the staff responses when a concurrent check-out wins', async () => {
      const closed = openRecord({ checkOutAt: now });
      const lost = staffFixture({ record: openRecord(), recordAfterRace: closed, updated: null });
      await expect(lost.service.checkOut(self, onSite, req)).rejects.toMatchObject({
        status: 409, response: { message: 'تم تسجيل الانصراف لهذا اليوم بالفعل', data: { alreadyCheckedOut: true, record: closed } },
      });
      const gone = staffFixture({ record: openRecord(), recordAfterRace: null, updated: null });
      await expect(gone.service.checkOut(self, onSite, req)).rejects.toMatchObject({ status: 404, message: 'سجل الحضور غير موجود' });
    });
  });

  describe('returning from leave', () => {
    const leftAt = new Date('2026-12-14T04:50:00.000Z'); // 07:50 Riyadh
    const leaveDoc = (over: Fields = {}) => ({
      _id: new Types.ObjectId(leaveId), teacherId: new Types.ObjectId(personId), teacherName: 'أ. أروى',
      leaveAt: '07:45', status: 'approved', returnedAt: null, save: jest.fn(async () => undefined), ...over,
    });
    const reopened = {
      checkOutAt: null, checkOutMethod: null, checkOutCoordinates: null, checkOutDistanceMeters: null,
      checkOutVerification: null, checkOutMockLocationSuspected: false, workMinutes: null,
      earlyLeaveMinutes: null, earlyLeaveApproved: false, approvedLeaveAt: null,
    };

    it('keeps the teacher reopening, leave stamp, notices and response', async () => {
      const leave = leaveDoc();
      const record = openRecord({ checkOutAt: leftAt, workMinutes: 30, earlyLeaveMinutes: 370, earlyLeaveApproved: true, approvedLeaveAt: '07:45' });
      const fixture = teacherFixture({ leave, record, settings: settingsWith({ schoolNetworkIps: [schoolIp] }) });
      const result = await fixture.service.returnFromLeave({ ...self, role: 'TEACHER' }, { ...onSite, mockLocationSuspected: true }, req);
      expect(record).toMatchObject(reopened);
      expect(record.save).toHaveBeenCalledTimes(1);
      expect(leave).toMatchObject({
        departedAt: leftAt, returnedAt: now, returnDistanceMeters: 0,
        returnVerification: { gps: true, network: true }, returnMockLocationSuspected: true,
      });
      expect(leave.save).toHaveBeenCalledTimes(1);
      expect(fixture.notify.mock.calls.map(([notice]: Fields[]) => notice.recipientId)).toEqual([ownerId, personId]);
      expect(fixture.notify).toHaveBeenCalledWith({
        recipientId: ownerId, type: 'leave_returned', title: 'عادت أ. أروى من الاستئذان',
        body: 'خرجت الساعة 07:50 وعادت الساعة 08:20',
        data: { leaveRequestId: leaveId, teacherId: personId, teacherName: 'أ. أروى', date: '2026-12-14', departedAt: leftAt, returnedAt: now },
      });
      expect(result).toEqual({ status: true, message: 'تم تسجيل عودتك من الاستئذان', data: {
        leaveRequestId: leaveId, departedAt: leftAt, returnedAt: now, distanceMeters: 0, verification: { gps: true, network: true },
      } });
    });

    it('keeps the staff reopening, leave stamp, notices and response', async () => {
      const leave = leaveDoc();
      const record = openRecord({ checkOutAt: leftAt });
      const fixture = staffFixture({ leave, record });
      const result = await fixture.service.returnFromLeave(self, onSite, req);
      expect(fixture.records.updateOne).toHaveBeenCalledWith(
        { schoolId: new Types.ObjectId(schoolId), staffId: fixture.person._id, date: today, _id: record._id },
        { $set: reopened },
      );
      expect(leave).toMatchObject({
        departedAt: leftAt, returnedAt: now, returnDistanceMeters: 0,
        returnVerification: { gps: true, network: false }, returnMockLocationSuspected: false,
      });
      expect(fixture.notify.mock.calls.map(([notice]: Fields[]) => notice.recipientId)).toEqual([ownerId]);
      expect(fixture.notify).toHaveBeenCalledWith({
        recipientId: ownerId, type: 'staff_leave_returned', title: 'عاد أ. بشرى من الاستئذان',
        body: 'خرج الساعة 07:50 وعاد الساعة 08:20',
        data: { leaveRequestId: leaveId, staffId: personId, staffName: 'أ. بشرى', date: '2026-12-14', departedAt: leftAt, returnedAt: now },
      });
      expect(result).toEqual({ status: true, message: 'تم تسجيل عودتك من الاستئذان', data: {
        leaveRequestId: leaveId, departedAt: leftAt, returnedAt: now, distanceMeters: 0, verification: { gps: true, network: false },
      } });
    });

    it('keeps the leave time when nothing was checked out, and leaves the record alone', async () => {
      const teacher = teacherFixture({ leave: leaveDoc(), record: openRecord() });
      await teacher.service.returnFromLeave({ ...self, role: 'TEACHER' }, onSite, req);
      expect(teacher.notify.mock.calls[0][0]).toMatchObject({ body: 'خرجت الساعة 07:45 وعادت الساعة 08:20', data: { departedAt: null } });
      const staff = staffFixture({ leave: leaveDoc(), record: null });
      await staff.service.returnFromLeave(self, onSite, req);
      expect(staff.records.updateOne).not.toHaveBeenCalled();
      expect(staff.notify.mock.calls[0][0]).toMatchObject({ body: 'خرج الساعة 07:45 وعاد الساعة 08:20' });
    });

    it('defaults both sides to Asia/Riyadh when the school has no timezone (FIX-4c)', async () => {
      jest.setSystemTime(new Date('2026-12-14T08:30:00.000Z'));
      const leftSevenUtc = new Date('2026-12-14T07:00:00.000Z');
      const settings = settingsWith({ timezone: undefined });
      const teacher = teacherFixture({ leave: leaveDoc(), record: openRecord({ checkOutAt: leftSevenUtc }), settings });
      await teacher.service.returnFromLeave({ ...self, role: 'TEACHER' }, onSite, req);
      expect(teacher.notify.mock.calls[0][0]).toMatchObject({ body: 'خرجت الساعة 10:00 وعادت الساعة 11:30' });
      const staff = staffFixture({ leave: leaveDoc(), record: openRecord({ checkOutAt: leftSevenUtc }), settings });
      await staff.service.returnFromLeave(self, onSite, req);
      expect(staff.notify.mock.calls[0][0]).toMatchObject({ body: 'خرج الساعة 10:00 وعاد الساعة 11:30' });
    });

    it('falls back to Asia/Riyadh on both sides when the school timezone is invalid (FIX-4c)', async () => {
      jest.setSystemTime(new Date('2026-12-14T08:30:00.000Z'));
      const leftSevenUtc = new Date('2026-12-14T07:00:00.000Z');
      const settings = settingsWith({ timezone: 'Not/AZone' });
      const teacher = teacherFixture({ leave: leaveDoc(), record: openRecord({ checkOutAt: leftSevenUtc }), settings });
      await expect(teacher.service.returnFromLeave({ ...self, role: 'TEACHER' }, onSite, req))
        .resolves.toMatchObject({ status: true });
      expect(teacher.notify.mock.calls[0][0]).toMatchObject({ body: 'خرجت الساعة 10:00 وعادت الساعة 11:30' });

      const staff = staffFixture({ leave: leaveDoc(), record: openRecord({ checkOutAt: leftSevenUtc }), settings });
      await expect(staff.service.returnFromLeave(self, onSite, req))
        .resolves.toMatchObject({ status: true });
      expect(staff.notify.mock.calls[0][0]).toMatchObject({ body: 'خرج الساعة 10:00 وعاد الساعة 11:30' });
    });

    it.each(['teacher', 'staff'] as const)('%s keeps the return when the notice fails', async kind => {
      const options = { leave: leaveDoc(), record: null, notificationError: new Error('down') };
      await expect(act(kind, 'returnFromLeave', options).result).resolves.toMatchObject({ status: true });
    });

    it.each(['teacher', 'staff'] as const)('%s keeps the no-leave and second-return responses', async kind => {
      await expect(act(kind, 'returnFromLeave', { leave: null }).result)
        .rejects.toMatchObject({ status: 400, message: 'لا يوجد استئذان معتمد لك اليوم' });
      await expect(act(kind, 'returnFromLeave', { leave: leaveDoc({ returnedAt: leftAt }) }).result)
        .rejects.toMatchObject({ status: 409, message: 'تم تسجيل عودتك من الاستئذان بالفعل' });
    });
  });

  describe('manual entry', () => {
    it('keeps the teacher record', async () => {
      const fixture = teacherFixture();
      await fixture.service.createManual(manager, { teacherId: personId, date: '2026-12-14', checkInAt: '07:30' });
      expect(fixture.attendance.create).toHaveBeenCalledWith({
        teacherId: new Types.ObjectId(personId), date: today, checkInAt: new Date('2026-12-14T04:30:00.000Z'),
        lateMinutes: 30, expectedWorkMinutes: 420, isWorkingDay: true, method: 'manual', coordinates: null,
        distanceMeters: null, verification: { gps: false, network: false }, mockLocationSuspected: false,
        recordedBy: new Types.ObjectId(managerId), notes: '', name: 'أ. سارة',
      });
    });

    it('keeps the staff record and response', async () => {
      const fixture = staffFixture();
      const result = await fixture.service.createManual(manager, {
        staffId: personId, date: '2026-12-14', checkInAt: '2026-12-14T04:30:00.000Z', checkOutAt: '2026-12-14T05:00:00.000Z',
      });
      const stored = {
        schoolId: new Types.ObjectId(schoolId), staffId: fixture.person._id, name: 'أ. بشرى', role: 'SUPERVISOR',
        date: today, checkInAt: new Date('2026-12-14T04:30:00.000Z'), checkOutAt: new Date('2026-12-14T05:00:00.000Z'),
        method: 'manual', checkOutMethod: 'manual', checkOutVerification: { gps: false, network: false },
        recordedBy: new Types.ObjectId(managerId), notes: '', lateMinutes: 30, earlyLeaveMinutes: 360,
        workMinutes: 30, expectedWorkMinutes: 420, isWorkingDay: true,
      };
      expect(fixture.records.create).toHaveBeenCalledWith(stored);
      expect(result).toMatchObject({ status: true, message: 'تم تسجيل الحضور يدويًا', data: stored });
    });

    it('keeps the staff record without a check-out', async () => {
      const fixture = staffFixture();
      await fixture.service.createManual(manager, { staffId: personId, date: '2026-12-14', checkInAt: '2026-12-14T04:30:00.000Z' });
      expect(fixture.records.create.mock.calls[0][0]).toMatchObject({
        checkOutAt: null, checkOutMethod: null, checkOutVerification: null, earlyLeaveMinutes: null, workMinutes: null,
      });
    });
  });

  describe('manual correction', () => {
    const located = () => openRecord({
      method: 'location', coordinates: onSite, distanceMeters: 3, verification: { gps: true, network: false },
      mockLocationSuspected: true, checkOutAt: new Date('2026-12-14T05:10:00.000Z'), checkOutMethod: 'location',
      checkOutCoordinates: onSite, checkOutDistanceMeters: 3, checkOutVerification: { gps: true, network: false },
      checkOutMockLocationSuspected: true, lateReason: 'traffic', lateReasonAt: now, workMinutes: 50,
    });
    const manualIn = { method: 'manual', coordinates: null, distanceMeters: null, verification: { gps: false, network: false }, mockLocationSuspected: false };
    const manualOut = {
      checkOutMethod: 'manual', checkOutCoordinates: null, checkOutDistanceMeters: null,
      checkOutVerification: { gps: false, network: false }, checkOutMockLocationSuspected: false,
    };

    it('keeps the teacher corrections, lateness, approval flag and duration', async () => {
      const record = located();
      const fixture = teacherFixture({ record, leave: { leaveAt: '13:00', status: 'approved' } });
      const result = await fixture.service.update(recordId, { checkInAt: '07:10', checkOutAt: '13:00' }, manager);
      expect(result).toBe(record);
      expect(record).toMatchObject({
        ...manualIn, ...manualOut, checkInAt: new Date('2026-12-14T04:10:00.000Z'), lateMinutes: 10,
        expectedWorkMinutes: 420, isWorkingDay: true, lateReason: 'traffic',
        checkOutAt: new Date('2026-12-14T10:00:00.000Z'), earlyLeaveMinutes: 60,
        earlyLeaveApproved: true, approvedLeaveAt: '13:00', workMinutes: 350, recordedBy: new Types.ObjectId(managerId),
      });
      expect(record.save).toHaveBeenCalledTimes(1);
    });

    it('clears a teacher late reason once the corrected arrival is on time', async () => {
      const record = located();
      await teacherFixture({ record }).service.update(recordId, { checkInAt: '06:55' }, manager);
      expect(record).toMatchObject({ lateMinutes: 0, lateReason: null, lateReasonAt: null, workMinutes: 75, checkOutMethod: 'location' });
    });

    it('keeps the staff corrections, lateness and duration', async () => {
      const record = located();
      const fixture = staffFixture({ record });
      const result = await fixture.service.update(manager, recordId, {
        checkInAt: '2026-12-14T04:10:00.000Z', checkOutAt: '2026-12-14T05:00:00.000Z',
      });
      expect(result).toEqual({ status: true, message: 'تم تعديل سجل الحضور', data: record });
      expect(record).toMatchObject({
        ...manualIn, ...manualOut, checkInAt: new Date('2026-12-14T04:10:00.000Z'), lateMinutes: 10,
        expectedWorkMinutes: 420, isWorkingDay: true, lateReason: 'traffic',
        checkOutAt: new Date('2026-12-14T05:00:00.000Z'), earlyLeaveMinutes: 360, workMinutes: 50,
        recordedBy: new Types.ObjectId(managerId),
      });
      expect(record).not.toHaveProperty('earlyLeaveApproved');
    });

    it('keeps a staff late reason when the corrected arrival is on time', async () => {
      const record = located();
      await staffFixture({ record }).service.update(manager, recordId, { checkInAt: '2026-12-14T03:55:00.000Z' });
      expect(record).toMatchObject({ lateMinutes: 0, lateReason: 'traffic', workMinutes: 75, checkOutMethod: 'location' });
    });

    it('keeps an unchanged time from touching the record', async () => {
      const teacher = located();
      await teacherFixture({ record: teacher }).service.update(recordId, { checkInAt: '07:20' }, manager);
      expect(teacher).toMatchObject({ method: 'location', lateMinutes: 80, workMinutes: 50 });
      const staff = located();
      await staffFixture({ record: staff }).service.update(manager, recordId, { checkInAt: '2026-12-14T04:20:00.000Z' });
      expect(staff).toMatchObject({ method: 'location', lateMinutes: 80, workMinutes: 50 });
    });
  });
});
