import { Test, TestingModule } from '@nestjs/testing';
import { MongooseModule, getConnectionToken } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { DutyService } from '../duty/duty.service';
import { LeaveRequest, LeaveRequestSchema } from '../duty/schemas/leave-request.schema';
import { DutySupervisor, DutySupervisorSchema } from '../duty/schemas/duty-supervisor.schema';
import { Substitution, SubstitutionSchema } from '../duty/schemas/substitution.schema';
import { School, SchoolSchema } from '../platform/schools/schemas/school.schema';
import { AcademicYear, AcademicYearSchema } from '../academic-years/schemas/academic-year.schema';
import { Teacher, TeacherSchema } from '../teachers/schemas/teacher.schema';
import { Lecture, LectureSchema } from '../lectures/schemas/lecture.schema';
import { Term, TermSchema } from '../terms/schemas/term.schema';
import { Class, ClassSchema } from '../classes/schemas/class.schema';
import { Admin, AdminSchema } from '../admin/schemas/admin.schema';
import { StaffAttendance, StaffAttendanceSchema } from '../staff-attendance/schemas/staff-attendance.schema';
import { StaffLeaveRequest, StaffLeaveRequestSchema } from '../staff-attendance/schemas/staff-leave-request.schema';
import { TeacherAttendance, TeacherAttendanceSchema } from './schemas/teacher-attendance.schema';
import { TeacherAbsenceExcuse, TeacherAbsenceExcuseSchema } from './schemas/teacher-absence-excuse.schema';
import { TeacherAttendanceService } from './teacher-attendance.service';
import { TeacherAbsenceExcuseService } from './teacher-absence-excuse.service';
import { schoolNow } from './teacher-presence.util';
import { tenantLocalStorage } from '../tenancy/tenant-storage';

const URI = (process.env.MONGODB_URI || 'mongodb://localhost:27017/nasaq-test').replace(
  /\/([^/?]+)(\?.*)?$/,
  (_m, db, query = '') => `/${db}-early-leave-approval${query}`,
);

const TODAY = schoolNow('Asia/Riyadh').label;
const addDays = (label: string, n: number) =>
  new Date(Date.parse(`${label}T00:00:00.000Z`) + n * 86400_000).toISOString().slice(0, 10);
/** A Sunday at least a week back: a school day that is over, whenever this runs. */
const DAY = (() => {
  for (let i = 7; i < 14; i++) {
    const label = addDays(TODAY, -i);
    if (new Date(`${label}T00:00:00.000Z`).getUTCDay() === 0) return label;
  }
  throw new Error('unreachable');
})();
const d = (label: string) => new Date(`${label}T00:00:00.000Z`);
const riyadh = (label: string, time: string) => new Date(`${label}T${time}:00.000+03:00`);

const WEEK = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].map((day) => {
  const working = !['friday', 'saturday'].includes(day);
  return { day, isWorkingDay: working, startTime: working ? '07:00' : null, endTime: working ? '13:00' : null };
});

/**
 * An early departure is «بإذن» when the teacher has an approved استئذان for
 * that day, whenever it was approved. In practice she asks, leaves at once,
 * and the principal approves that evening: the flag snapshotted at check-out
 * stayed false, and the reports never read it anyway.
 */
describe('early leave approved after check-out', () => {
  let moduleRef: TestingModule;
  let conn: Connection;
  const m: Record<string, any> = {};
  const schoolId = new Types.ObjectId();
  const ownerId = new Types.ObjectId();
  const huda = new Types.ObjectId();
  const mona = new Types.ObjectId();

  const owner = { role: 'OWNER', userId: String(ownerId), schoolId: String(schoolId), name: 'المديرة' };
  const asTeacher = (id: Types.ObjectId) => ({ role: 'TEACHER', userId: String(id), schoolId: String(schoolId) });
  const asSchool = <T>(fn: () => Promise<T>) => tenantLocalStorage.run({ schoolId: String(schoolId) } as any, fn);

  let duty: DutyService;
  let attendance: TeacherAttendanceService;

  beforeAll(async () => {
    const models = [
      [LeaveRequest.name, LeaveRequestSchema], [DutySupervisor.name, DutySupervisorSchema],
      [Substitution.name, SubstitutionSchema], [School.name, SchoolSchema], [AcademicYear.name, AcademicYearSchema],
      [Teacher.name, TeacherSchema], [Lecture.name, LectureSchema], [Term.name, TermSchema], [Class.name, ClassSchema],
      [Admin.name, AdminSchema], [StaffAttendance.name, StaffAttendanceSchema],
      [StaffLeaveRequest.name, StaffLeaveRequestSchema], [TeacherAttendance.name, TeacherAttendanceSchema],
      [TeacherAbsenceExcuse.name, TeacherAbsenceExcuseSchema],
    ] as const;
    moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(URI),
        MongooseModule.forFeature(models.map(([name, schema]) => ({ name, schema }))),
      ],
    }).compile();
    conn = moduleRef.get(getConnectionToken());
    for (const [name] of models) m[name] = conn.models[name];
    await m[LeaveRequest.name].init();
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  beforeEach(async () => {
    for (const model of Object.values(m)) await model.collection.deleteMany({});
    const notifications = { notify: jest.fn().mockResolvedValue(undefined) } as any;
    duty = new DutyService(
      m[LeaveRequest.name], m[DutySupervisor.name], m[Substitution.name], m[Teacher.name], m[Lecture.name],
      m[TeacherAttendance.name], m[Term.name], m[Class.name], m[Admin.name], m[StaffAttendance.name],
      m[StaffLeaveRequest.name], notifications,
    );
    const excuses = new TeacherAbsenceExcuseService(
      m[TeacherAbsenceExcuse.name], m[TeacherAttendance.name], m[Teacher.name], m[School.name], m[Admin.name],
      notifications, undefined, m[LeaveRequest.name],
    );
    attendance = new TeacherAttendanceService(
      m[TeacherAttendance.name], m[Teacher.name], m[School.name], m[LeaveRequest.name], m[Admin.name],
      notifications, excuses,
    );

    await m[School.name].collection.insertOne({
      _id: schoolId, name: 'مدرسة', slug: `s${Math.random()}`, email: 'a@b.c', subscriptionStatus: 'active',
      isActive: true, settings: { timezone: 'Asia/Riyadh', workSchedule: WEEK, holidays: [] },
    });
    for (const [_id, name] of [[huda, 'هدى'], [mona, 'منى']] as const) {
      await m[Teacher.name].collection.insertOne({ _id, name, email: `${String(_id)}@t.sa`, isActive: true, workDays: [], schoolId });
    }
  });

  /** What checkOut() wrote when she left at `time` with no approval yet: 13:00 is the end of the day. */
  const leftEarly = async (teacherId: Types.ObjectId, time: string, minutes: number, extra: any = {}) =>
    (
      await m[TeacherAttendance.name].collection.insertOne({
        teacherId, date: d(DAY), checkInAt: riyadh(DAY, '06:55'), checkOutAt: riyadh(DAY, time), method: 'location',
        isWorkingDay: true, lateMinutes: 0, earlyLeaveMinutes: minutes, workMinutes: 300,
        earlyLeaveApproved: false, approvedLeaveAt: null, schoolId, ...extra,
      })
    ).insertedId;

  const ask = (teacherId: Types.ObjectId, leaveAt = '11:30') =>
    asSchool(() => duty.createLeaveRequest({ date: DAY, leaveAt, reason: 'ظرف' } as any, asTeacher(teacherId)));
  const review = (id: any, status: 'approved' | 'rejected') =>
    asSchool(() => duty.reviewLeaveRequest(String(id), { status } as any, owner));
  const recordOf = (teacherId: Types.ObjectId) =>
    m[TeacherAttendance.name].collection.findOne({ teacherId, date: d(DAY) });
  const summary = () => asSchool(() => attendance.getMonthlySummary({ dateFrom: DAY, dateTo: DAY } as any, owner));
  const rowOf = async (teacherId: Types.ObjectId) =>
    ((await summary()) as any).data.find((r: any) => String(r.teacherId) === String(teacherId));

  /** Inserted straight into the database, as old leaves are: nothing synced. */
  const storedLeave = (teacherId: Types.ObjectId, over: any = {}) =>
    m[LeaveRequest.name].collection.insertOne({
      teacherId, teacherName: '', date: d(DAY), kind: 'early_leave', leaveAt: '11:30', status: 'approved',
      reason: '', schoolId, ...over,
    });

  it('marks the day «بإذن» when the principal approves after she left', async () => {
    const { data: leave }: any = await ask(huda);
    await leftEarly(huda, '11:30', 90);
    expect((await recordOf(huda)).earlyLeaveApproved).toBe(false);

    await review(leave._id, 'approved');

    const record = await recordOf(huda);
    expect(record.earlyLeaveApproved).toBe(true);
    expect(record.approvedLeaveAt).toBe('11:30');
    expect(record.earlyLeaveMinutes).toBe(90); // the clock is the clock

    expect(await rowOf(huda)).toMatchObject({
      daysLeftEarly: 1,
      totalEarlyLeaveMinutes: 90,
      daysLeftEarlyApproved: 1,
      earlyLeaveMinutesApproved: 90,
      daysLeftEarlyUnapproved: 0,
      earlyLeaveMinutesUnapproved: 0,
    });
  });

  it('puts the flag back when an approval is taken back', async () => {
    const { data: leave }: any = await ask(huda);
    await leftEarly(huda, '11:30', 90);
    await review(leave._id, 'approved');
    await review(leave._id, 'rejected');

    const record = await recordOf(huda);
    expect(record.earlyLeaveApproved).toBe(false);
    expect(record.approvedLeaveAt).toBeNull();
    expect(await rowOf(huda)).toMatchObject({ daysLeftEarlyApproved: 0, daysLeftEarlyUnapproved: 1, earlyLeaveMinutesUnapproved: 90 });
  });

  it('puts the flag back when an approved leave is cancelled', async () => {
    const { data: leave }: any = await ask(huda);
    await leftEarly(huda, '11:30', 90);
    await review(leave._id, 'approved');
    expect((await recordOf(huda)).earlyLeaveApproved).toBe(true);
    await asSchool(() => duty.cancelLeaveRequest(String(leave._id), owner));

    expect((await recordOf(huda)).earlyLeaveApproved).toBe(false);
  });

  it('counts old records as «بإذن» from the leaves, with no sync and no repair', async () => {
    await storedLeave(huda);
    await leftEarly(huda, '10:46', 134);

    expect(await rowOf(huda)).toMatchObject({ daysLeftEarlyApproved: 1, earlyLeaveMinutesApproved: 134 });
    // The stored flag is left as it was: only the report reads the leaves.
    expect((await recordOf(huda)).earlyLeaveApproved).toBe(false);
  });

  it('does not count an approved full-day absence as permission to leave early', async () => {
    await storedLeave(huda, { kind: 'full_day', leaveAt: null, groupId: new Types.ObjectId() });
    await leftEarly(huda, '11:30', 90);

    expect(await rowOf(huda)).toMatchObject({ daysLeftEarlyApproved: 0, daysLeftEarlyUnapproved: 1 });
  });

  it('counts an early departure with no approved leave as «بدون إذن»', async () => {
    await ask(huda); // still pending
    await leftEarly(huda, '12:00', 60);

    expect(await rowOf(huda)).toMatchObject({
      daysLeftEarlyApproved: 0,
      daysLeftEarlyUnapproved: 1,
      earlyLeaveMinutesUnapproved: 60,
    });
  });

  it('keeps the halves adding up in every row, the overview, «حضوري» and today', async () => {
    await storedLeave(huda);
    await leftEarly(huda, '11:30', 90);
    await leftEarly(mona, '12:20', 40);

    const report: any = await summary();
    for (const row of report.data) {
      expect(row.daysLeftEarlyApproved + row.daysLeftEarlyUnapproved).toBe(row.daysLeftEarly);
      expect(row.earlyLeaveMinutesApproved + row.earlyLeaveMinutesUnapproved).toBe(row.totalEarlyLeaveMinutes);
    }
    expect(report.overview).toMatchObject({
      totalLeftEarlyApproved: 1,
      totalLeftEarlyUnapproved: 1,
      totalEarlyLeaveMinutesApproved: 90,
      totalEarlyLeaveMinutesUnapproved: 40,
    });

    const mine: any = await asSchool(() =>
      attendance.getMyStats(asTeacher(huda), { dateFrom: DAY, dateTo: DAY }),
    );
    expect(mine.data).toMatchObject({
      daysLeftEarly: 1,
      daysLeftEarlyApproved: 1,
      daysLeftEarlyUnapproved: 0,
      earlyLeaveMinutesApproved: 90,
      earlyLeaveMinutesUnapproved: 0,
    });

    const today: any = await asSchool(() => attendance.getTodaySnapshot(DAY, owner));
    expect(today).toMatchObject({ leftEarly: 2, leftEarlyApproved: 1, leftEarlyUnapproved: 1 });
  });

  it('still returns the report when the leaves cannot be read, with the split unknown', async () => {
    await storedLeave(huda);
    await leftEarly(huda, '11:30', 90);
    const find = jest.spyOn(m[LeaveRequest.name], 'find').mockImplementation(() => {
      throw new Error('leaves unavailable');
    });
    try {
      const report: any = await summary();
      const row = report.data.find((r: any) => String(r.teacherId) === String(huda));
      expect(row).toMatchObject({ daysLeftEarly: 1, totalEarlyLeaveMinutes: 90 });
      expect(row).toMatchObject({
        daysLeftEarlyApproved: null, daysLeftEarlyUnapproved: null,
        earlyLeaveMinutesApproved: null, earlyLeaveMinutesUnapproved: null,
      });
      expect(report.overview).toMatchObject({ totalLeftEarlyApproved: null, totalLeftEarlyUnapproved: null });

      const today: any = await asSchool(() => attendance.getTodaySnapshot(DAY, owner));
      expect(today).toMatchObject({ leftEarly: 1, leftEarlyApproved: null, leftEarlyUnapproved: null });
    } finally {
      find.mockRestore();
    }
  });

  it('sets the flag from the leave when a check-out is corrected by hand', async () => {
    await storedLeave(huda, { leaveAt: '11:00' });
    const id = await leftEarly(huda, '12:00', 60);

    await asSchool(() => attendance.update(String(id), { checkOutAt: '11:30' } as any, owner));

    const record = await recordOf(huda);
    expect(record.earlyLeaveMinutes).toBe(90);
    expect(record.earlyLeaveApproved).toBe(true);
    expect(record.approvedLeaveAt).toBe('11:00');
  });

  it('leaves a day with no check-out alone', async () => {
    const { data: leave }: any = await ask(huda);
    await m[TeacherAttendance.name].collection.insertOne({
      teacherId: huda, date: d(DAY), checkInAt: riyadh(DAY, '06:55'), checkOutAt: null, method: 'location',
      isWorkingDay: true, earlyLeaveApproved: false, approvedLeaveAt: null, schoolId,
    });

    await review(leave._id, 'approved');

    expect((await recordOf(huda)).earlyLeaveApproved).toBe(false);
  });
});
