import { HttpException } from '@nestjs/common';
import { Model, Types } from 'mongoose';
import { Admin } from '../admin/schemas/admin.schema';
import { LeaveRequest } from '../duty/schemas/leave-request.schema';
import { NotificationsService } from '../notifications/notifications.service';
import { School } from '../platform/schools/schemas/school.schema';
import { Teacher } from '../teachers/schemas/teacher.schema';
import { TeacherAbsenceExcuseService } from './teacher-absence-excuse.service';
import { TeacherAttendance } from './schemas/teacher-attendance.schema';
import { TeacherAttendanceService } from './teacher-attendance.service';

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
 * FIX-1: Teacher attendance computes "today" in the school's timezone, not UTC.
 */
describe('TeacherAttendanceService school-day "today" (FIX-1)', () => {
  const schoolId = '6ab000000000000000000061';
  const teacherId = '6ab000000000000000000062';
  const adminId = '6ab000000000000000000063';
  const onSite = { lat: 24.7136, lng: 46.6753 };
  const req = { ip: '203.0.113.5', headers: {} };

  // 00:30 on Monday 14 Dec 2026 in Riyadh (UTC+3), still Sunday 13 Dec in UTC.
  const riyadhAfterMidnight = new Date('2026-12-13T21:30:00.000Z');
  // 10:00 on Monday 14 Dec 2026 in Riyadh (07:00 UTC) — both calendars agree.
  const riyadhMorning = new Date('2026-12-14T07:00:00.000Z');
  const dec14 = new Date('2026-12-14T00:00:00.000Z');

  const workSchedule = [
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
    endTime: '14:00',
  }));

  const build = (options: {
    records?: Fields[];
    leaves?: Fields[];
    timezone?: string;
  } = {}) => {
    const records: Fields[] = [...(options.records ?? [])];
    const leaves: Fields[] = [...(options.leaves ?? [])];

    const matchesDate = (docDate: unknown, queryDate: unknown): boolean => {
      if (!queryDate) return true;
      const t = new Date(docDate as Date).getTime();
      if (queryDate instanceof Date) return t === queryDate.getTime();
      const range = queryDate as { $gte?: Date; $lte?: Date };
      return (!range.$gte || t >= range.$gte.getTime()) && (!range.$lte || t <= range.$lte.getTime());
    };

    const findMatching = (list: Fields[], query: Fields) =>
      list.filter((doc) => {
        if (query.teacherId && String(doc.teacherId) !== String(query.teacherId)) return false;
        if (query.date && !matchesDate(doc.date, query.date)) return false;
        if (query.lateReason === null && doc.lateReason !== null) return false;
        if (query.lateMinutes && (Number(doc.lateMinutes ?? 0) <= 0)) return false;
        return true;
      });

    const attendance = {
      findOne: jest.fn((query: Fields) => {
        const hit = findMatching(records, query)[0] ?? null;
        return chain(hit);
      }),
      find: jest.fn((query: Fields) => chain(findMatching(records, query))),
      create: jest.fn(async (payload: Fields) => {
        const doc: Fields = {
          _id: new Types.ObjectId(),
          ...payload,
          save: jest.fn(async () => doc),
        };
        records.push(doc);
        return doc;
      }),
    };

    const teachers = {
      findById: jest.fn(() => chain({ _id: new Types.ObjectId(teacherId), name: 'أ. سارة' })),
      find: jest.fn(() =>
        chain([{ _id: new Types.ObjectId(teacherId), name: 'أ. سارة', workDays: null }]),
      ),
    };

    const settings = {
      teacherCheckInEnabled: true,
      location: onSite,
      checkInRadiusMeters: 150,
      schoolNetworkIps: [],
      timezone: options.timezone ?? 'Asia/Riyadh',
      workSchedule,
    };
    const schools = { findById: jest.fn(() => chain({ settings })) };

    const leaveModel = {
      findOne: jest.fn((query: Fields) => {
        const hit =
          leaves.find(
            (l) =>
              String(l.teacherId) === String(query.teacherId) &&
              matchesDate(l.date, query.date),
          ) ?? null;
        return chain(hit);
      }),
    };

    const admins = { find: jest.fn(() => chain([])) };
    const notify = jest.fn(async () => undefined);

    const service = new TeacherAttendanceService(
      model<TeacherAttendance>(attendance),
      model<Teacher>(teachers),
      model<School>(schools),
      model<LeaveRequest>(leaveModel),
      model<Admin>(admins),
      { notify } as unknown as NotificationsService,
      {} as TeacherAbsenceExcuseService,
    );

    return { service, attendance, leaveModel, records };
  };

  afterEach(() => jest.useRealTimers());

  describe.each([
    ['00:30 Riyadh (21:30Z previous UTC day)', riyadhAfterMidnight],
    ['10:00 Riyadh (07:00Z regression)', riyadhMorning],
  ])('at %s', (_label, clock) => {
    beforeEach(() => jest.useFakeTimers({ now: clock }));

    const teacherUser = { userId: teacherId, schoolId };
    const adminUser = { userId: adminId, schoolId };

    it('checkIn stores 2026-12-14, duplicate checkIn rejects with 409, and checkOut finds it', async () => {
      const { service, records } = build();

      await service.checkIn(teacherUser, onSite, req);
      expect(records).toHaveLength(1);
      expect((records[0].date as Date).toISOString()).toBe(dec14.toISOString());

      await expect(service.checkIn(teacherUser, onSite, req)).rejects.toThrow(HttpException);
      await expect(service.checkIn(teacherUser, onSite, req)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ message: 'تم تسجيل حضورك اليوم بالفعل' }),
      });

      jest.setSystemTime(new Date(clock.getTime() + 60_000));
      const out = await service.checkOut(teacherUser, onSite, req);
      expect(out.status).toBe(true);
      expect(records[0].checkOutAt).toEqual(new Date(clock.getTime() + 60_000));
    });

    it('returnFromLeave looks up 2026-12-14 leave request', async () => {
      const leave = {
        _id: new Types.ObjectId(),
        teacherId: new Types.ObjectId(teacherId),
        date: dec14,
        status: 'approved',
        returnedAt: null,
        save: jest.fn(async () => undefined),
      };
      const { service, leaveModel } = build({ leaves: [leave] });

      const res = await service.returnFromLeave(teacherUser, onSite, req);
      expect(res.status).toBe(true);
      expect(leaveModel.findOne).toHaveBeenCalledWith(expect.objectContaining({ date: dec14 }));
    });

    it('createManual accepts 2026-12-14 and refuses 2026-12-15 as future', async () => {
      const { service, records } = build();

      await service.createManual(adminUser, {
        teacherId,
        date: '2026-12-14',
        checkInAt: '07:10',
      });
      expect(records).toHaveLength(1);
      expect((records[0].date as Date).toISOString()).toBe(dec14.toISOString());

      await expect(
        service.createManual(adminUser, {
          teacherId,
          date: '2026-12-15',
          checkInAt: '07:10',
        }),
      ).rejects.toMatchObject({
        status: 400,
        message: 'لا يمكن تسجيل حضور بتاريخ مستقبلي',
      });
    });

    it('findAbsent() with no date reports 2026-12-14', async () => {
      const { service } = build();
      const res = await service.findAbsent(undefined, adminUser);
      expect((res.date as Date).toISOString()).toBe(dec14.toISOString());
      expect(res.isWorkingDay).toBe(true);
      expect(res.totalAbsent).toBe(1);
    });

    it('pendingLateReason marks 2026-12-14 record isToday: true and submitLateReason finds it with no dto.date', async () => {
      const rec = {
        _id: new Types.ObjectId(),
        teacherId: new Types.ObjectId(teacherId),
        name: 'أ. سارة',
        date: dec14,
        checkInAt: new Date('2026-12-14T04:20:00.000Z'),
        lateMinutes: 20,
        lateReason: null as string | null,
        lateReasonAt: null as Date | null,
        lateReasonStatus: null as string | null,
        save: jest.fn(async () => undefined),
      };
      const { service } = build({ records: [rec] });

      const pending = await service.pendingLateReason(teacherUser);
      expect(pending).toMatchObject({
        status: true,
        data: { pending: true, date: '2026-12-14', isToday: true, lateMinutes: 20 },
      });

      const submitted = await service.submitLateReason(teacherUser, { reason: 'ازدحام' });
      expect(submitted).toMatchObject({
        status: true,
        data: { date: '2026-12-14', lateReason: 'ازدحام' },
      });
    });
  });
});
