import { Model, Types } from 'mongoose';
import { Admin } from '../../admin/schemas/admin.schema';
import { LeaveRequest } from '../../duty/schemas/leave-request.schema';
import { NotificationsService } from '../../notifications/notifications.service';
import { School } from '../../platform/schools/schemas/school.schema';
import {
  StaffAbsenceExcuse,
  StaffAbsenceNotice,
} from '../../staff-attendance/schemas/staff-absence-excuse.schema';
import { StaffAttendance } from '../../staff-attendance/schemas/staff-attendance.schema';
import { StaffAbsenceSweepService } from '../../staff-attendance/staff-absence-sweep.service';
import { TeacherAbsenceExcuse } from '../../teacher-attendance/schemas/teacher-absence-excuse.schema';
import { TeacherAbsenceNotice } from '../../teacher-attendance/schemas/teacher-absence-notice.schema';
import { TeacherAbsenceSweepService } from '../../teacher-attendance/teacher-absence-sweep.service';
import { TeacherAttendance } from '../../teacher-attendance/schemas/teacher-attendance.schema';
import { TeacherAttendanceService } from '../../teacher-attendance/teacher-attendance.service';
import { Teacher } from '../../teachers/schemas/teacher.schema';
import { tenantLocalStorage } from '../../tenancy/tenant-storage';

type PersonType = 'teacher' | 'staff';
type Fields = Record<string, unknown>;

interface Chain<T> extends PromiseLike<T> {
  lean(): Chain<T>;
  exec(): Promise<T>;
  select(): Chain<T>;
  setOptions(): Chain<T>;
}

const chain = <T>(value: T): Chain<T> => {
  const query: Chain<T> = {
    then: (ok, fail) => Promise.resolve(value).then(ok, fail),
    lean: () => query,
    exec: () => Promise.resolve(value),
    select: () => query,
    setOptions: () => query,
  };
  return query;
};

const model = <T>(stub: object) => stub as unknown as Model<T>;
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
 * Pins `TeacherAbsenceSweepService` and `StaffAbsenceSweepService` before
 * sharing their implementation (X-1d-c). Differences between teacher and staff
 * are pinned as they are today.
 */
describe('Absence sweep compatibility', () => {
  const schoolId = '6ab000000000000000000051';
  const aliceId = new Types.ObjectId('6ab000000000000000000052');
  const bobId = new Types.ObjectId('6ab000000000000000000053');

  const baseSettings = (over: Fields = {}): Fields => ({
    teacherCheckInEnabled: true,
    staffCheckInEnabled: true,
    timezone: 'Asia/Riyadh',
    workSchedule: defaultSchedule,
    holidays: [],
    ...over,
  });

  const makeSchool = (over: Fields = {}) => ({
    _id: new Types.ObjectId(schoolId),
    settings: baseSettings(over),
  });

  interface Options {
    people?: Fields[];
    present?: Types.ObjectId[];
    explained?: Types.ObjectId[];
    noticed?: Types.ObjectId[];
    plannedLeaves?: Types.ObjectId[];
    everRecorded?: Types.ObjectId[];
    duplicateIds?: Types.ObjectId[];
    createError?: Error;
    notifyError?: Error;
    alertLimitError?: Error;
    schools?: Fields[];
  }

  const build = (kind: PersonType, options: Options = {}) => {
    const people = options.people ?? [{ _id: aliceId, name: 'أ. أليس', workDays: null }];
    const present = options.present ?? [];
    const explained = options.explained ?? [];
    const noticed = options.noticed ?? [];
    const plannedLeaves = options.plannedLeaves ?? [];
    const everRecorded = options.everRecorded ?? people.map((p) => p._id as Types.ObjectId);
    const duplicateIds = new Set((options.duplicateIds ?? []).map(String));

    const tenantsDuringQuery: (string | undefined)[] = [];
    const personKey = kind === 'teacher' ? 'teacherId' : 'staffId';

    const peopleModel = {
      find: jest.fn(() => {
        tenantsDuringQuery.push(tenantLocalStorage.getStore()?.schoolId);
        return chain(people);
      }),
    };
    const attendanceModel = {
      find: jest.fn(() => chain(present.map((id) => ({ [personKey]: id })))),
      distinct: jest.fn(() => chain(everRecorded)),
    };
    const excuseModel = {
      find: jest.fn(() => chain(explained.map((id) => ({ [personKey]: id })))),
    };
    const createdNotices: Fields[] = [];
    const noticeModel = {
      find: jest.fn(() => chain(noticed.map((id) => ({ [personKey]: id })))),
      create: jest.fn(async (doc: Fields) => {
        if (options.createError) throw options.createError;
        const pid = String(doc[personKey]);
        if (duplicateIds.has(pid)) {
          const dup = Object.assign(new Error('dup'), { code: 11000 });
          throw dup;
        }
        createdNotices.push(doc);
        return doc;
      }),
    };
    const leaveModel = {
      find: jest.fn(() => chain(plannedLeaves.map((id) => ({ teacherId: id })))),
    };
    const schoolModel = {
      find: jest.fn(() => chain(options.schools ?? [])),
    };
    const notify = jest.fn(async (notice: Fields) => {
      void notice;
      if (options.notifyError) throw options.notifyError;
    });
    const alertTeacherAbsenceLimit = jest.fn(async () => {
      if (options.alertLimitError) throw options.alertLimitError;
      return false;
    });

    if (kind === 'teacher') {
      const service = new TeacherAbsenceSweepService(
        model<School>(schoolModel),
        model<Teacher>(peopleModel),
        model<TeacherAttendance>(attendanceModel),
        model<TeacherAbsenceExcuse>(excuseModel),
        model<TeacherAbsenceNotice>(noticeModel),
        { notify } as unknown as NotificationsService,
        { alertTeacherAbsenceLimit } as unknown as TeacherAttendanceService,
        model<LeaveRequest>(leaveModel),
      );
      return {
        service,
        peopleModel,
        attendanceModel,
        noticeModel,
        leaveModel,
        schoolModel,
        notify,
        alertTeacherAbsenceLimit,
        createdNotices,
        tenantsDuringQuery,
      };
    }

    const service = new StaffAbsenceSweepService(
      model<School>(schoolModel),
      model<Admin>(peopleModel),
      model<StaffAttendance>(attendanceModel),
      model<StaffAbsenceExcuse>(excuseModel),
      model<StaffAbsenceNotice>(noticeModel),
      { notify } as unknown as NotificationsService,
    );
    return {
      service,
      peopleModel,
      attendanceModel,
      noticeModel,
      leaveModel,
      schoolModel,
      notify,
      alertTeacherAbsenceLimit,
      createdNotices,
      tenantsDuringQuery,
    };
  };

  describe.each(['teacher', 'staff'] as const)('%s shared behaviour', (kind) => {
    const noticeType =
      kind === 'teacher' ? 'teacher_absence_excuse_required' : 'staff_absence_excuse_required';

    it('returns 0 when settings are missing or check-in is disabled', async () => {
      const missing = build(kind);
      await expect(
        missing.service.sweepSchool({ _id: schoolId }, riyadhAt('2026-10-01', '14:00')),
      ).resolves.toBe(0);

      const off = build(kind);
      await expect(
        off.service.sweepSchool(
          makeSchool({ teacherCheckInEnabled: false, staffCheckInEnabled: false }),
          riyadhAt('2026-10-01', '14:00'),
        ),
      ).resolves.toBe(0);
      expect(off.peopleModel.find).not.toHaveBeenCalled();
    });

    it('waits until 30 minutes after endTime and sends at the exact boundary', async () => {
      // Thu 2026-10-01 ends at 13:00 => 13:29 is too early, 13:30 triggers.
      const before = build(kind);
      await expect(
        before.service.sweepSchool(makeSchool(), riyadhAt('2026-10-01', '13:29')),
      ).resolves.toBe(0);
      expect(before.notify).not.toHaveBeenCalled();

      const atBoundary = build(kind);
      await expect(
        atBoundary.service.sweepSchool(makeSchool(), riyadhAt('2026-10-01', '13:30')),
      ).resolves.toBe(1);
      expect(atBoundary.notify).toHaveBeenCalledWith({
        recipientId: aliceId,
        type: noticeType,
        title: 'لم يُسجَّل حضورك اليوم',
        body: '2026-10-01 — إن كنت غائبًا فبيّن السبب، وإن كنت حاضرًا فأبلغ الإدارة.',
        data: { date: '2026-10-01' },
      });
      expect(atBoundary.tenantsDuringQuery).toEqual([schoolId]);
    });

    it('sends nothing on holidays or non-working days', async () => {
      const holiday = build(kind);
      await expect(
        holiday.service.sweepSchool(
          makeSchool({ holidays: [{ name: 'إجازة', startDate: '2026-10-01', endDate: '2026-10-01' }] }),
          riyadhAt('2026-10-01', '14:00'),
        ),
      ).resolves.toBe(0);

      const friday = build(kind);
      await expect(
        friday.service.sweepSchool(makeSchool(), riyadhAt('2026-10-02', '14:00')),
      ).resolves.toBe(0);
    });

    it('skips present, excused, already-noticed, and never-checked-in people', async () => {
      const id3 = new Types.ObjectId('6ab000000000000000000054');
      const id4 = new Types.ObjectId('6ab000000000000000000055');
      const id5 = new Types.ObjectId('6ab000000000000000000056');
      const fixture = build(kind, {
        people: [
          { _id: aliceId },
          { _id: bobId },
          { _id: id3 },
          { _id: id4 },
          { _id: id5 },
        ],
        present: [bobId],
        explained: [id3],
        noticed: [id4],
        everRecorded: [aliceId, bobId, id3, id4],
      });
      await expect(
        fixture.service.sweepSchool(makeSchool(), riyadhAt('2026-10-01', '14:00')),
      ).resolves.toBe(1);
      expect(fixture.notify).toHaveBeenCalledTimes(1);
      expect(fixture.notify.mock.calls[0][0].recipientId).toEqual(aliceId);
    });

    it('skips people hired/created after end of day, but includes same-day starts', async () => {
      const fixture = build(kind, {
        people: [
          {
            _id: aliceId,
            hireDate: new Date('2026-10-01T15:00:00.000Z'),
            createdAt: new Date('2026-10-01T15:00:00.000Z'),
          },
          {
            _id: bobId,
            hireDate: new Date('2026-10-02T00:00:00.000Z'),
            createdAt: new Date('2026-10-02T00:00:00.000Z'),
          },
        ],
      });
      await expect(
        fixture.service.sweepSchool(makeSchool(), riyadhAt('2026-10-01', '14:00')),
      ).resolves.toBe(1);
      expect(fixture.notify).toHaveBeenCalledTimes(1);
      expect(fixture.notify.mock.calls[0][0].recipientId).toEqual(aliceId);
    });

    it('skips on duplicate notice (11000) and rethrows unexpected insert errors', async () => {
      const dup = build(kind, { duplicateIds: [aliceId] });
      await expect(
        dup.service.sweepSchool(makeSchool(), riyadhAt('2026-10-01', '14:00')),
      ).resolves.toBe(0);
      expect(dup.notify).not.toHaveBeenCalled();

      const err = build(kind, { createError: new Error('db write failed') });
      await expect(
        err.service.sweepSchool(makeSchool(), riyadhAt('2026-10-01', '14:00')),
      ).rejects.toThrow('db write failed');
    });

    it('logs and does not increment sent when notifications.notify throws', async () => {
      const fixture = build(kind, { notifyError: new Error('push down') });
      await expect(
        fixture.service.sweepSchool(makeSchool(), riyadhAt('2026-10-01', '14:00')),
      ).resolves.toBe(0);
      expect(fixture.createdNotices).toHaveLength(1);
    });

    it('sweep() loops active schools, isolates per-school errors, and blocks overlapping runs', async () => {
      const fixture = build(kind, {
        schools: [{ _id: 's1' }, { _id: 's2' }],
      });
      const spy = jest
        .spyOn(fixture.service, 'sweepSchool')
        .mockRejectedValueOnce(new Error('bad school'))
        .mockResolvedValueOnce(1);

      await fixture.service.sweep(riyadhAt('2026-10-01', '14:00'));
      expect(spy).toHaveBeenCalledTimes(2);
      expect(fixture.schoolModel.find).toHaveBeenCalledWith({ isActive: { $ne: false } });

      // Overlapping call while already running is a no-op.
      let releaseFirst!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const slow = build(kind, { schools: [{ _id: 's1' }] });
      const slowSpy = jest
        .spyOn(slow.service, 'sweepSchool')
        .mockImplementationOnce(async () => {
          await barrier;
          return 0;
        });

      const firstRun = slow.service.sweep(riyadhAt('2026-10-01', '14:00'));
      await slow.service.sweep(riyadhAt('2026-10-01', '14:00'));
      expect(slowSpy).toHaveBeenCalledTimes(1);
      releaseFirst();
      await firstRun;
    });
  });

  describe('teacher vs staff differences', () => {
    it('reads its own checkInEnabled flag and emits its own notification type', async () => {
      const teacher = build('teacher');
      await expect(
        teacher.service.sweepSchool(
          makeSchool({ teacherCheckInEnabled: false, staffCheckInEnabled: true }),
          riyadhAt('2026-10-01', '14:00'),
        ),
      ).resolves.toBe(0);

      const staff = build('staff');
      await expect(
        staff.service.sweepSchool(
          makeSchool({ teacherCheckInEnabled: true, staffCheckInEnabled: false }),
          riyadhAt('2026-10-01', '14:00'),
        ),
      ).resolves.toBe(0);
    });

    it('uses hireDate for teachers and createdAt for staff', async () => {
      const future = new Date('2026-10-02T00:00:00.000Z');
      const past = new Date('2026-09-01T00:00:00.000Z');

      const teacher = build('teacher', {
        people: [{ _id: aliceId, hireDate: past, createdAt: future }],
      });
      await expect(
        teacher.service.sweepSchool(makeSchool(), riyadhAt('2026-10-01', '14:00')),
      ).resolves.toBe(1);

      const staff = build('staff', {
        people: [{ _id: aliceId, hireDate: future, createdAt: past }],
      });
      await expect(
        staff.service.sweepSchool(makeSchool(), riyadhAt('2026-10-01', '14:00')),
      ).resolves.toBe(1);
    });

    it('uses Teacher.workDays for teachers and per-person workSchedule (own endTime and days) for staff', async () => {
      const teacher = build('teacher', {
        people: [
          { _id: aliceId, workDays: ['sunday', 'monday'] },
          { _id: bobId, workDays: null },
        ],
      });
      // Thu 2026-10-01: Alice does not work Thursday; Bob does.
      await expect(
        teacher.service.sweepSchool(makeSchool(), riyadhAt('2026-10-01', '14:00')),
      ).resolves.toBe(1);
      expect(teacher.notify.mock.calls[0][0].recipientId).toEqual(bobId);

      // Staff: Alice leaves at 12:00 (ready at 12:30), Bob follows school 13:00 (not ready at 12:30).
      const staff = build('staff', {
        people: [
          {
            _id: aliceId,
            workSchedule: [{ day: 'thursday', isWorkingDay: true, startTime: '06:00', endTime: '12:00' }],
          },
          { _id: bobId, workSchedule: [] },
        ],
      });
      await expect(
        staff.service.sweepSchool(makeSchool(), riyadhAt('2026-10-01', '12:30')),
      ).resolves.toBe(1);
      expect(staff.notify.mock.calls[0][0].recipientId).toEqual(aliceId);

      // Staff working a Saturday when school is off:
      const satStaff = build('staff', {
        people: [
          {
            _id: aliceId,
            workSchedule: [{ day: 'saturday', isWorkingDay: true, startTime: '06:00', endTime: '12:00' }],
          },
        ],
      });
      await expect(
        satStaff.service.sweepSchool(makeSchool(), riyadhAt('2026-10-03', '12:30')),
      ).resolves.toBe(1);
    });

    it('skips approved full-day planned absences for teachers only', async () => {
      const teacher = build('teacher', { plannedLeaves: [aliceId] });
      await expect(
        teacher.service.sweepSchool(makeSchool(), riyadhAt('2026-10-01', '14:00')),
      ).resolves.toBe(0);

      const staff = build('staff', { plannedLeaves: [aliceId] });
      await expect(
        staff.service.sweepSchool(makeSchool(), riyadhAt('2026-10-01', '14:00')),
      ).resolves.toBe(1);
      expect(staff.leaveModel.find).not.toHaveBeenCalled();
    });

    it('teacher runs alertTeacherAbsenceLimit after claiming notice even if notify failed, and swallows errors', async () => {
      const now = riyadhAt('2026-10-01', '14:00');
      const fixture = build('teacher', {
        notifyError: new Error('push down'),
        alertLimitError: new Error('limit down'),
      });
      await expect(fixture.service.sweepSchool(makeSchool(), now)).resolves.toBe(0);
      expect(fixture.alertTeacherAbsenceLimit).toHaveBeenCalledTimes(1);
      expect(fixture.alertTeacherAbsenceLimit).toHaveBeenCalledWith(
        expect.objectContaining({ _id: aliceId }),
        new Date('2026-10-01T00:00:00.000Z'),
        schoolId,
        now,
      );
    });
  });
});
