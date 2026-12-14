import { Model } from 'mongoose';
import { Admin } from '../../admin/schemas/admin.schema';
import { LeaveRequest } from '../../duty/schemas/leave-request.schema';
import { NotificationsService } from '../../notifications/notifications.service';
import { School } from '../../platform/schools/schemas/school.schema';
import { StaffAbsenceExcuse } from '../../staff-attendance/schemas/staff-absence-excuse.schema';
import { StaffAttendance } from '../../staff-attendance/schemas/staff-attendance.schema';
import { StaffLeaveRequest } from '../../staff-attendance/schemas/staff-leave-request.schema';
import { StaffAttendanceService } from '../../staff-attendance/staff-attendance.service';
import { TeacherAbsenceExcuseService } from '../../teacher-attendance/teacher-absence-excuse.service';
import { TeacherAttendanceService } from '../../teacher-attendance/teacher-attendance.service';
import { TeacherAttendance } from '../../teacher-attendance/schemas/teacher-attendance.schema';
import { Teacher } from '../../teachers/schemas/teacher.schema';

/** Pin the differences between the two current APIs before sharing their maths. */
describe('Teacher and staff summary compatibility', () => {
  const id = '60d5ecb8b5c9c22b8c8b4001';
  const owner = {
    userId: '60d5ecb8b5c9c22b8c8b4002',
    schoolId: '60d5ecb8b5c9c22b8c8b4200',
    role: 'OWNER',
  };
  const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
  const model = <T>(stub: object) => stub as unknown as Model<T>;
  const week = [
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

  const build = (
    options: {
      present?: string[];
      snapshotPresent?: number;
      ownDays?: string[];
      accepted?: string[];
      holiday?: string;
      timezone?: string;
    } = {},
  ) => {
    const presentDates = (options.present ?? []).map(day);
    const accepted = new Set(options.accepted ?? []);
    const row = () => ({
      daysPresent: options.snapshotPresent ?? presentDates.length,
      daysPresentOnWorkingDays: options.snapshotPresent ?? presentDates.length,
      daysLate: 0,
      daysLatenessNotTracked: 0,
      presentDates: [...presentDates],
      lateDates: [],
      untrackedDates: [],
      earlyDays: [],
    });
    const settings = {
      timezone: options.timezone ?? 'Asia/Riyadh',
      workSchedule: week,
      holidays: options.holiday
        ? [
            {
              name: 'holiday',
              startDate: options.holiday,
              endDate: options.holiday,
            },
          ]
        : [],
    };
    const schools = model<School>({
      findById: () => ({
        setOptions: () => ({ lean: async () => ({ settings }) }),
      }),
    });
    const notify = { notify: jest.fn() } as unknown as NotificationsService;
    const teacher = new TeacherAttendanceService(
      model<TeacherAttendance>({
        aggregate: async () => [
          {
            teacherId: id,
            teacherName: 'person',
            teacherDeleted: false,
            ...row(),
          },
        ],
      }),
      model<Teacher>({
        find: () => ({
          select: () => ({
            lean: async () => [
              { _id: id, name: 'person', workDays: options.ownDays },
            ],
          }),
        }),
      }),
      schools,
      model<LeaveRequest>({
        find: () => ({
          select: () => ({ lean: () => ({ exec: async () => [] }) }),
        }),
      }),
      model<Admin>({}),
      notify,
      {
        excusedByTeacher: async () => new Map([[id, accepted.size]]),
        excusedDatesByTeacher: async () => new Map([[id, accepted]]),
      } as unknown as TeacherAbsenceExcuseService,
    );
    const staff = new StaffAttendanceService(
      model<StaffAttendance>({
        aggregate: async () => [
          { staffId: id, name: 'person', role: 'SUPERVISOR', ...row() },
        ],
      }),
      model<Admin>({
        find: () => ({
          select: () => ({
            sort: () => ({
              lean: async () => [
                { _id: id, username: 'person', role: 'SUPERVISOR' },
              ],
            }),
            lean: async () =>
              options.ownDays
                ? [
                    {
                      _id: id,
                      workSchedule: week.map((d) => ({
                        ...d,
                        isWorkingDay: options.ownDays.includes(d.day),
                      })),
                    },
                  ]
                : [],
          }),
        }),
      }),
      schools,
      model<StaffLeaveRequest>({}),
      notify,
      model<StaffAbsenceExcuse>({
        find: () => ({
          select: () => ({
            lean: async () =>
              [...accepted].map((date) => ({ staffId: id, date: day(date) })),
          }),
        }),
      }),
    );
    return {
      teacher: (
        dateFrom: string,
        dateTo: string,
        now = '2026-09-24T11:00:00.000Z',
      ) =>
        teacher.getMonthlySummary({ dateFrom, dateTo }, owner, {
          now: new Date(now),
        }),
      staff: (dateFrom: string, dateTo: string) =>
        staff.getSummary(owner, { dateFrom, dateTo }),
    };
  };

  afterEach(() => jest.useRealTimers());

  it('excludes unfinished and future days for both teacher and staff while keeping each response shape (FIX-2)', async () => {
    jest.useFakeTimers({ now: new Date('2026-09-20T21:30:00.000Z') }); // Mon 2026-09-21 00:30 Riyadh
    const services = build({ present: ['2026-09-21'] });
    const teacher = await services.teacher(
      '2026-09-20',
      '2026-09-22',
      '2026-09-20T21:30:00.000Z',
    );
    const staff = await services.staff('2026-09-20', '2026-09-22');
    expect(teacher).toMatchObject({ workingDays: 1, todayInProgress: true });
    expect(teacher.data[0]).toMatchObject({
      workingDays: 1,
      daysAbsent: 1,
      absentDates: [{ date: '2026-09-20', excused: false }],
    });
    expect(staff.workingDays).toBe(1);
    expect(staff.data[0]).toMatchObject({
      workingDays: 1,
      daysAbsent: 1,
      absentDates: [{ date: '2026-09-20', excused: false }],
    });
    expect(staff).not.toHaveProperty('todayInProgress');
    expect(staff).not.toHaveProperty('overview');
    expect(staff.data[0]).not.toHaveProperty('attendanceRate');
    expect(staff.data[0]).not.toHaveProperty('punctualityRate');
  });

  it('FIX-2: staff summary on Mon 10:00 Riyadh excludes Mon-Thu; Mon 23:00 counts Mon; personal schedule matches', async () => {
    // 2026-12-13 (Sun) .. 2026-12-17 (Thu). School ends at 13:00 Riyadh.
    const services = build();
    jest.useFakeTimers({ now: new Date('2026-12-14T07:00:00.000Z') }); // Mon 10:00 Riyadh
    const morning = await services.staff('2026-12-13', '2026-12-17');
    expect(morning.workingDays).toBe(1);
    expect(morning.data[0]).toMatchObject({
      workingDays: 1,
      daysAbsent: 1,
      absentDates: [{ date: '2026-12-13', excused: false }],
    });

    jest.useFakeTimers({ now: new Date('2026-12-14T20:00:00.000Z') }); // Mon 23:00 Riyadh
    const evening = await services.staff('2026-12-13', '2026-12-17');
    expect(evening.workingDays).toBe(2);
    expect(evening.data[0]).toMatchObject({
      workingDays: 2,
      daysAbsent: 2,
      absentDates: [
        { date: '2026-12-13', excused: false },
        { date: '2026-12-14', excused: false },
      ],
    });

    // Personal schedule (Sun, Mon, Wed): Mon 10:00 counts only Sun; Mon 23:00 counts Sun + Mon (never Wed).
    const ownServices = build({ ownDays: ['sunday', 'monday', 'wednesday'] });
    jest.useFakeTimers({ now: new Date('2026-12-14T07:00:00.000Z') });
    const ownMorning = await ownServices.staff('2026-12-13', '2026-12-17');
    expect(ownMorning.data[0]).toMatchObject({
      workingDays: 1,
      daysAbsent: 1,
      absentDates: [{ date: '2026-12-13', excused: false }],
    });

    jest.useFakeTimers({ now: new Date('2026-12-14T20:00:00.000Z') });
    const ownEvening = await ownServices.staff('2026-12-13', '2026-12-17');
    expect(ownEvening.data[0]).toMatchObject({
      workingDays: 2,
      daysAbsent: 2,
      absentDates: [
        { date: '2026-12-13', excused: false },
        { date: '2026-12-14', excused: false },
      ],
    });
  });

  it.each([
    { now: '2026-09-20T09:59:00.000Z', expectedDays: 0, inProgress: true },
    { now: '2026-09-20T10:00:00.000Z', expectedDays: 1, inProgress: false },
  ])(
    'keeps the school end-time boundary at $now for both teacher and staff',
    async ({ now, expectedDays, inProgress }) => {
      jest.useFakeTimers({ now: new Date(now) });
      const services = build();
      const teacher = await services.teacher('2026-09-20', '2026-09-20', now);
      expect(teacher).toMatchObject({
        workingDays: expectedDays,
        todayInProgress: inProgress,
      });
      expect(teacher.data[0].daysAbsent).toBe(expectedDays);
      const staff = await services.staff('2026-09-20', '2026-09-20');
      expect(staff.workingDays).toBe(expectedDays);
      expect(staff.data[0].daysAbsent).toBe(expectedDays);
    },
  );

  it('retains the own-weekday teacher count and staff snapshot count when dates are missing', async () => {
    const services = build({
      ownDays: ['sunday', 'tuesday'],
      snapshotPresent: 1,
    });
    const teacher = await services.teacher('2026-09-20', '2026-09-24');
    const staff = await services.staff('2026-09-20', '2026-09-24');
    expect(teacher.data[0]).toMatchObject({ workingDays: 2, daysAbsent: 2 });
    expect(staff.data[0]).toMatchObject({ workingDays: 2, daysAbsent: 1 });
    expect(teacher.data[0].absentDates).toEqual(staff.data[0].absentDates);
  });

  it('keeps excuse counts separate from absences and preserves each response key', async () => {
    const services = build({
      present: ['2026-09-20'],
      accepted: ['2026-09-20', '2026-09-21'],
    });
    const teacher = await services.teacher('2026-09-20', '2026-09-21');
    const staff = await services.staff('2026-09-20', '2026-09-21');
    expect(teacher.data[0]).toMatchObject({
      daysAbsent: 1,
      daysAbsentExcused: 1,
      daysAbsentUnexcused: 0,
    });
    expect(staff.data[0]).toMatchObject({ daysAbsent: 1, daysExcused: 2 });
    expect(teacher.data[0].absentDates).toEqual([
      { date: '2026-09-21', excused: true },
    ]);
    expect(staff.data[0].absentDates).toEqual(teacher.data[0].absentDates);
  });

  it('excludes the same declared holiday from both calendars', async () => {
    const services = build({ holiday: '2026-09-21' });
    expect(
      (await services.teacher('2026-09-20', '2026-09-24')).workingDays,
    ).toBe(4);
    expect((await services.staff('2026-09-20', '2026-09-24')).workingDays).toBe(
      4,
    );
  });

  it('keeps the different reversed-range outcomes', async () => {
    const services = build();
    expect(
      (await services.teacher('2026-09-24', '2026-09-20')).workingDays,
    ).toBe(0);
    await expect(
      services.staff('2026-09-24', '2026-09-20'),
    ).rejects.toMatchObject({
      status: 400,
      message: 'بداية الفترة يجب ألا تكون بعد نهايتها',
    });
  });

  it('returns the existing Arabic 400 on invalid school timezone for staff summary (FIX-2)', async () => {
    const services = build({ timezone: 'invalid/timezone' });
    await expect(
      services.teacher('2026-09-20', '2026-09-24'),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      services.staff('2026-09-20', '2026-09-24'),
    ).rejects.toMatchObject({
      status: 400,
      message: 'المنطقة الزمنية للمدرسة أو الوقت غير صالح',
    });
  });
});
