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

  it('excludes unfinished teacher days but keeps the staff range and response fields', async () => {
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
    expect(staff.workingDays).toBe(3);
    expect(staff.data[0]).toMatchObject({
      workingDays: 3,
      daysAbsent: 2,
      absentDates: [
        { date: '2026-09-20', excused: false },
        { date: '2026-09-22', excused: false },
      ],
    });
    expect(staff).not.toHaveProperty('todayInProgress');
    expect(staff).not.toHaveProperty('overview');
    expect(staff.data[0]).not.toHaveProperty('attendanceRate');
    expect(staff.data[0]).not.toHaveProperty('punctualityRate');
  });

  it.each([
    { now: '2026-09-20T09:59:00.000Z', teacherDays: 0, inProgress: true },
    { now: '2026-09-20T10:00:00.000Z', teacherDays: 1, inProgress: false },
  ])(
    'keeps the school end-time boundary at $now',
    async ({ now, teacherDays, inProgress }) => {
      const services = build();
      const teacher = await services.teacher('2026-09-20', '2026-09-20', now);
      expect(teacher).toMatchObject({
        workingDays: teacherDays,
        todayInProgress: inProgress,
      });
      expect(teacher.data[0].daysAbsent).toBe(teacherDays);
      expect(
        (await services.staff('2026-09-20', '2026-09-20')).workingDays,
      ).toBe(1);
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

  it('does not add teacher clock validation to the staff summary', async () => {
    const services = build({ timezone: 'invalid/timezone' });
    await expect(
      services.teacher('2026-09-20', '2026-09-24'),
    ).rejects.toBeInstanceOf(RangeError);
    expect((await services.staff('2026-09-20', '2026-09-24')).workingDays).toBe(
      5,
    );
  });
});
