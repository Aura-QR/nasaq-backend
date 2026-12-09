import { BadRequestException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import mongoose, { Model, Types } from 'mongoose';
import { RemoteLearningService } from './remote-learning.service';
import { RemoteLearningStatsService } from './remote-learning-stats.service';
import { RemoteLearningController } from './remote-learning.controller';
import { RemoteDay, RemoteDaySchema } from './schemas/remote-day.schema';
import { RemoteLessonLink, RemoteLessonLinkSchema } from './schemas/remote-lesson-link.schema';
import { PreparationStatsService } from '../preparation/preparation-stats.service';
import { PreparationController } from '../preparation/preparation.controller';
import { Lecture, LectureSchema } from '../lectures/schemas/lecture.schema';
import { Class, ClassSchema } from '../classes/schemas/class.schema';
import { GradeLevel, GradeLevelSchema } from '../grade-levels/schemas/grade-level.schema';
import { Stage, StageSchema } from '../stages/schemas/stage.schema';
import { Teacher, TeacherSchema } from '../teachers/schemas/teacher.schema';
import { Student, StudentSchema } from '../students/schemas/student.schema';
import { SubjectOffering, SubjectOfferingSchema } from '../subject-offerings/schemas/subject-offering.schema';
import { Subject, SubjectSchema } from '../subjects/schemas/subject.schema';
import { TeacherAttendance, TeacherAttendanceSchema } from '../teacher-attendance/schemas/teacher-attendance.schema';
import { TeacherAbsenceExcuse, TeacherAbsenceExcuseSchema } from '../teacher-attendance/schemas/teacher-absence-excuse.schema';
import { LeaveRequest, LeaveRequestSchema } from '../duty/schemas/leave-request.schema';
import { Attendance, AttendanceSchema } from '../attendance/schemas/attendance.schema';
import { DailyTracking, DailyTrackingSchema } from '../daily-tracking/schemas/daily-tracking.schema';
import { Preparation, PreparationSchema } from '../preparation/schemas/preparation.schema';
import { PreparationResource, PreparationResourceSchema } from '../preparation/schemas/preparation-resource.schema';
import { HomeworkSubmission, HomeworkSubmissionSchema } from '../preparation/schemas/homework-submission.schema';
import { Exam, ExamSchema } from '../exams/schemas/exam.schema';
import { ExamResult, ExamResultSchema } from '../exams/schemas/exam-result.schema';
import { Term, TermSchema } from '../terms/schemas/term.schema';
import { AcademicYear, AcademicYearSchema } from '../academic-years/schemas/academic-year.schema';
import { School, SchoolSchema } from '../platform/schools/schemas/school.schema';
import { RolesGuard } from '../auth/guards/roles.guard';
import { tenantLocalStorage } from '../tenancy/tenant-storage';

const URI = 'mongodb://localhost:27017/nasaq-platform-stats-test';

describe('platform statistics', () => {
  const schoolId = new Types.ObjectId();
  const yearId = new Types.ObjectId();
  const termId = new Types.ObjectId();
  const stageA = new Types.ObjectId();
  const stageB = new Types.ObjectId();
  const gradeA = new Types.ObjectId();
  const gradeB = new Types.ObjectId();
  const classA = new Types.ObjectId();
  const classB = new Types.ObjectId();
  const subjectId = new Types.ObjectId();
  const offering = new Types.ObjectId();
  const sara = new Types.ObjectId(); // has a standing link
  const noura = new Types.ObjectId(); // has none
  const reem = new Types.ObjectId(); // teaches nothing, prepares nothing
  const huda = new Types.ObjectId(); // left the school
  const user = { role: 'MANAGER', schoolId: String(schoolId) };
  // 2026-11-08 is a Sunday; the school is off on Friday and Saturday.
  const SUN = '2026-11-08';
  const NEXT_SUN = '2026-11-15';
  const at = (day: string) => new Date(`${day}T00:00:00.000Z`);

  const asTenant = <T>(fn: () => Promise<T>) =>
    tenantLocalStorage.run({ schoolId: String(schoolId), isAdminContext: false }, async () => await fn());
  const model = <T>(name: string, schema: any): Model<T> =>
    (mongoose.models[name] as Model<T>) || mongoose.model<T>(name, schema);
  const db = () => mongoose.connection;

  let remote: RemoteLearningStatsService;
  let prep: PreparationStatsService;
  let lectures: Record<string, Types.ObjectId>;

  beforeAll(async () => {
    // No background index builds: one that finishes after a beforeEach drops
    // the database lands on the fresh collection, and teachers' unique
    // {schoolId, email} then refuses the fixtures' teachers, who have no
    // email. That made the suite fail in a busy full run and pass alone.
    await mongoose.connect(URI, { autoIndex: false, autoCreate: false });
    model(SubjectOffering.name, SubjectOfferingSchema);
    model(Subject.name, SubjectSchema);
    model(Term.name, TermSchema);
    model(AcademicYear.name, AcademicYearSchema);
    model(School.name, SchoolSchema);
    const m = {
      days: model(RemoteDay.name, RemoteDaySchema),
      links: model(RemoteLessonLink.name, RemoteLessonLinkSchema),
      lectures: model(Lecture.name, LectureSchema),
      classes: model(Class.name, ClassSchema),
      grades: model(GradeLevel.name, GradeLevelSchema),
      stages: model(Stage.name, StageSchema),
      teachers: model(Teacher.name, TeacherSchema),
      students: model(Student.name, StudentSchema),
      preparations: model(Preparation.name, PreparationSchema),
      resources: model(PreparationResource.name, PreparationResourceSchema),
      exams: model(Exam.name, ExamSchema),
    };
    const base = new RemoteLearningService(
      m.days as any, m.links as any, m.lectures as any, m.classes as any, m.grades as any,
      m.stages as any, m.teachers as any, m.students as any, { notify: async () => undefined } as any,
    );
    remote = new RemoteLearningStatsService(
      base, m.days as any, m.links as any, m.lectures as any, m.classes as any, m.teachers as any, m.students as any,
      model(TeacherAttendance.name, TeacherAttendanceSchema) as any,
      model(Attendance.name, AttendanceSchema) as any,
      model(DailyTracking.name, DailyTrackingSchema) as any,
      m.preparations as any, m.resources as any,
      model(HomeworkSubmission.name, HomeworkSubmissionSchema) as any,
      m.exams as any,
      model(ExamResult.name, ExamResultSchema) as any,
      model(TeacherAbsenceExcuse.name, TeacherAbsenceExcuseSchema) as any,
      model(LeaveRequest.name, LeaveRequestSchema) as any,
    );
    prep = new PreparationStatsService(m.preparations as any, m.resources as any, m.exams as any, m.teachers as any);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await mongoose.connection.dropDatabase();
    const c = db();
    await c.collection('schools').insertOne({
      _id: schoolId, name: 'مدرسة',
      settings: {
        workSchedule: [
          { day: 'friday', isWorkingDay: false },
          { day: 'saturday', isWorkingDay: false },
        ],
        holidays: [],
      },
    } as any);
    await c.collection('academicyears').insertOne({ _id: yearId, schoolId, name: '1448', status: 'active' } as any);
    await c.collection('terms').insertOne({
      _id: termId, schoolId, academicYearId: yearId, name: 'الأول', order: 1, status: 'active',
      startDate: at('2026-09-01'), endDate: at('2027-01-15'),
    } as any);
    await c.collection('stages').insertMany([{ _id: stageA, schoolId, name: 'ابتدائي' }, { _id: stageB, schoolId, name: 'متوسط' }] as any);
    await c.collection('gradelevels').insertMany([{ _id: gradeA, schoolId, name: 'خامس', stageId: stageA }, { _id: gradeB, schoolId, name: 'أول متوسط', stageId: stageB }] as any);
    await c.collection('classes').insertMany([
      { _id: classA, schoolId, name: 'أ', gradeLevelId: gradeA, academicYearId: yearId },
      { _id: classB, schoolId, name: 'ب', gradeLevelId: gradeB, academicYearId: yearId },
    ] as any);
    await c.collection('subjects').insertOne({ _id: subjectId, schoolId, subjectName: 'رياضيات' } as any);
    await c.collection('subjectofferings').insertOne({ _id: offering, schoolId, subjectId } as any);
    await c.collection('teachers').insertMany([
      { _id: sara, schoolId, name: 'سارة', specialization: 'رياضيات', isActive: true, serviceEndedAt: null, meetingUrl: 'https://teams.microsoft.com/l/sara' },
      { _id: noura, schoolId, name: 'نورة', isActive: true, serviceEndedAt: null, meetingUrl: '' },
      { _id: reem, schoolId, name: 'ريم', isActive: true, serviceEndedAt: null },
      { _id: huda, schoolId, name: 'هدى', isActive: false, serviceEndedAt: at('2026-10-20') },
    ] as any);
    const lecture = (classId: Types.ObjectId, teacherId: Types.ObjectId, slot: number) => ({
      schoolId, termId, subjectOfferingId: offering, classId, teacherId, dayOfWeek: 'sunday', slot,
    });
    const r = await c.collection('lectures').insertMany([
      lecture(classA, sara, 1),
      lecture(classA, noura, 2),
      lecture(classA, noura, 3),
      lecture(classB, sara, 4),
    ] as any);
    lectures = { a1: r.insertedIds[0], a2: r.insertedIds[1], a3: r.insertedIds[2], b1: r.insertedIds[3] } as any;
  });

  const remoteDay = (startDate: string, endDate = startDate, stageIds: Types.ObjectId[] = []) =>
    db().collection('remote_days').insertOne({ schoolId, startDate: at(startDate), endDate: at(endDate), stageIds } as any);
  // Read long after every fixture date, so no test depends on the real date.
  const LATER = new Date('2027-03-01T12:00:00Z');
  const stats = (q: any, now = LATER) => asTenant(() => remote.stats(q, user, { now })).then((r: any) => r.data);

  describe('GET /remote-learning/stats', () => {
    it('remote scope: only the remote days, and only the classes they cover', async () => {
      await remoteDay(SUN, SUN, [stageA]);
      const d = await stats({ from: '2026-11-01', to: '2026-11-30' });
      expect(d).toMatchObject({ scope: 'remote', days: 1 });
      // Class B's Sunday lesson is not remote.
      expect(d.totals.lessons).toBe(3);
      expect(d.byClass.map((c: any) => c.className)).toEqual(['أ']);
      expect(d.byDay).toEqual([expect.objectContaining({ date: SUN, remote: true, lessons: 3 })]);
    });

    it('all scope: every working day, skipping days off and holidays', async () => {
      await db().collection('schools').updateOne(
        { _id: schoolId },
        { $set: { 'settings.holidays': [{ name: 'إجازة', startDate: at('2026-11-10'), endDate: at('2026-11-10') }] } },
      );
      const d = await stats({ from: SUN, to: '2026-11-14', scope: 'all' });
      // Sun, Mon, Wed, Thu: Tuesday is a holiday, Friday and Saturday are off.
      expect(d.days).toBe(4);
      expect(d.byDay.map((x: any) => x.date)).toEqual([SUN, '2026-11-09', '2026-11-11', '2026-11-12']);
      expect(d.totals.lessons).toBe(4);
      // No remote day: a link was never expected.
      expect(d.totals.lessonsWithLink).toBeNull();
      expect(d.byDay[0]).toMatchObject({ remote: false, lessonsWithLink: null });
    });

    it('links: a lesson link, the teacher link, and none', async () => {
      await remoteDay(SUN, SUN, [stageA]);
      await db().collection('remote_lesson_links').insertOne({ schoolId, lectureId: lectures.a2, date: at(SUN), joinUrl: 'https://zoom.us/j/1' } as any);
      const d = await stats({ from: SUN, to: SUN });
      expect(d.totals).toMatchObject({ lessons: 3, lessonsWithLink: 2 });
      const noura_ = d.byTeacher.find((t: any) => t.name === 'نورة');
      expect(noura_).toMatchObject({ lessons: 2, lessonsWithLink: 1 });
    });

    it('check-ins: two remote days expected, one remote check-in', async () => {
      await remoteDay(SUN, NEXT_SUN);
      await db().collection('teacherAttendance').insertMany([
        { schoolId, teacherId: sara, date: at(SUN), checkInAt: new Date(`${SUN}T05:00:00Z`), method: 'remote' },
        // A day she had no lesson does not count.
        { schoolId, teacherId: sara, date: at('2026-11-09'), checkInAt: new Date('2026-11-09T05:00:00Z'), method: 'location' },
      ] as any);
      const d = await stats({ from: SUN, to: NEXT_SUN });
      expect(d.days).toBe(6); // Sun–Thu, then Sunday again
      expect(d.byTeacher.find((t: any) => t.name === 'سارة')).toMatchObject({ daysExpected: 2, daysCheckedIn: 1, remoteCheckIns: 1 });
      expect(d.totals).toMatchObject({ teachersExpected: 2, teacherDaysExpected: 4, teacherDaysCheckedIn: 1, remoteCheckIns: 1 });
    });

    describe('excused and unexcused teacher absences', () => {
      // Class B has one lesson, Sara's, on Sunday: on a remote day for class
      // B's stage she alone is expected.
      const MON = '2026-11-09';
      const excuse = (teacherId: Types.ObjectId, day: string, status = 'accepted') =>
        ({ schoolId, teacherId, date: at(day), reason: 'مرض', status, submittedAt: at(day) });
      const leave = (teacherId: Types.ObjectId, day: string, status = 'approved', kind = 'full_day') =>
        ({ schoolId, teacherId, date: at(day), kind, status, reason: 'موعد' });
      const sara_ = (d: any) => d.byTeacher.find((t: any) => t.name === 'سارة');
      const sumHolds = (d: any) => {
        for (const t of [d.totals, ...d.byDay]) {
          expect(t.teacherDaysCheckedIn + t.teacherDaysAbsentExcused + t.teacherDaysAbsentUnexcused).toBe(t.teacherDaysExpected);
        }
        for (const t of d.byTeacher) {
          expect(t.daysCheckedIn + t.daysAbsentExcused + t.daysAbsentUnexcused).toBe(t.daysExpected);
        }
      };
      // Three Sundays, each a remote day for class B (Sara only).
      const SUN3 = '2026-11-22';
      const threeSundays = async () => {
        for (const day of [SUN, NEXT_SUN, SUN3]) await remoteDay(day, day, [stageB]);
      };
      const run = () => stats({ from: SUN, to: SUN3 });

      it('checked in, excused, nothing: one of each, in byTeacher and in totals', async () => {
        await threeSundays();
        await db().collection('teacherAttendance').insertOne({ schoolId, teacherId: sara, date: at(SUN), checkInAt: new Date(`${SUN}T05:00:00Z`), method: 'remote' } as any);
        await db().collection('teacherAbsenceExcuses').insertOne(excuse(sara, NEXT_SUN) as any);
        const d = await run();
        expect(sara_(d)).toMatchObject({ daysExpected: 3, daysCheckedIn: 1, daysAbsentExcused: 1, daysAbsentUnexcused: 1 });
        expect(d.totals).toMatchObject({ teacherDaysExpected: 3, teacherDaysCheckedIn: 1, teacherDaysAbsentExcused: 1, teacherDaysAbsentUnexcused: 1 });
        expect(d.byDay.map((x: any) => [x.teacherDaysCheckedIn, x.teacherDaysAbsentExcused, x.teacherDaysAbsentUnexcused])).toEqual([[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
        sumHolds(d);
      });

      it('an approved planned absence is excused; a pending or rejected excuse is not', async () => {
        await threeSundays();
        await db().collection('leaveRequests').insertMany([
          leave(sara, SUN),
          // Not a reason: still pending, or an early leave.
          leave(sara, NEXT_SUN, 'pending'),
          leave(sara, SUN3, 'approved', 'early_leave'),
        ] as any);
        await db().collection('teacherAbsenceExcuses').insertMany([excuse(sara, NEXT_SUN, 'pending'), excuse(sara, SUN3, 'rejected')] as any);
        const d = await run();
        expect(sara_(d)).toMatchObject({ daysAbsentExcused: 1, daysAbsentUnexcused: 2 });
        expect(d.totals).toMatchObject({ teacherDaysAbsentExcused: 1, teacherDaysAbsentUnexcused: 2 });
        sumHolds(d);
      });

      it('a day with both an excuse and a planned absence counts once', async () => {
        await threeSundays();
        await db().collection('teacherAbsenceExcuses').insertOne(excuse(sara, SUN) as any);
        await db().collection('leaveRequests').insertOne(leave(sara, SUN) as any);
        const d = await run();
        expect(sara_(d)).toMatchObject({ daysAbsentExcused: 1, daysAbsentUnexcused: 2 });
        expect(d.totals).toMatchObject({ teacherDaysAbsentExcused: 1, teacherDaysAbsentUnexcused: 2 });
        sumHolds(d);
      });

      it('an excuse on a day she checked in anyway: present, not excused', async () => {
        await threeSundays();
        await db().collection('teacherAttendance').insertOne({ schoolId, teacherId: sara, date: at(SUN), checkInAt: new Date(`${SUN}T05:00:00Z`), method: 'location' } as any);
        await db().collection('teacherAbsenceExcuses').insertOne(excuse(sara, SUN) as any);
        await db().collection('leaveRequests').insertOne(leave(sara, SUN) as any);
        const d = await run();
        expect(sara_(d)).toMatchObject({ daysCheckedIn: 1, daysAbsentExcused: 0, daysAbsentUnexcused: 2 });
        expect(d.totals).toMatchObject({ teacherDaysCheckedIn: 1, teacherDaysAbsentExcused: 0, teacherDaysAbsentUnexcused: 2 });
        sumHolds(d);
      });

      it('an excuse on a day she had no lesson in scope is ignored', async () => {
        await threeSundays();
        // Monday: a working day, but no lesson. And the existing numbers stay as they were.
        await remoteDay(MON, MON, [stageB]);
        await db().collection('teacherAbsenceExcuses').insertOne(excuse(sara, MON) as any);
        await db().collection('leaveRequests').insertOne(leave(sara, MON) as any);
        const d = await run();
        expect(sara_(d)).toMatchObject({ daysExpected: 3, daysCheckedIn: 0, daysAbsentExcused: 0, daysAbsentUnexcused: 3 });
        expect(d.totals).toMatchObject({ teacherDaysExpected: 3, teacherDaysAbsentExcused: 0, teacherDaysAbsentUnexcused: 3 });
        expect(d.byDay.find((x: any) => x.date === MON)).toMatchObject({ teacherDaysExpected: 0, teacherDaysAbsentExcused: 0, teacherDaysAbsentUnexcused: 0 });
        sumHolds(d);
      });

      it('the sum holds across teachers, days and scopes', async () => {
        await remoteDay(SUN, NEXT_SUN);
        await db().collection('teacherAttendance').insertMany([
          { schoolId, teacherId: sara, date: at(SUN), checkInAt: new Date(`${SUN}T05:00:00Z`), method: 'remote' },
          { schoolId, teacherId: noura, date: at(NEXT_SUN), checkInAt: new Date(`${NEXT_SUN}T05:00:00Z`), method: 'remote' },
        ] as any);
        await db().collection('teacherAbsenceExcuses').insertOne(excuse(noura, SUN) as any);
        await db().collection('leaveRequests').insertOne(leave(sara, NEXT_SUN) as any);
        for (const scope of ['remote', 'all']) {
          const d = await stats({ from: SUN, to: SUN3, scope });
          sumHolds(d);
        }
        const d = await stats({ from: SUN, to: NEXT_SUN });
        expect(d.totals).toMatchObject({ teacherDaysExpected: 4, teacherDaysCheckedIn: 2, teacherDaysAbsentExcused: 2, teacherDaysAbsentUnexcused: 0 });
      });
    });

    describe('only days that have ended', () => {
      const MON = '2026-11-09';
      // Sunday's school day ends at 13:00 Riyadh, 10:00 UTC.
      const endsAt13 = () =>
        db().collection('schools').updateOne(
          { _id: schoolId },
          { $push: { 'settings.workSchedule': { day: 'sunday', isWorkingDay: true, startTime: '07:00', endTime: '13:00' } } } as any,
        );
      const sumHolds = (d: any) => {
        for (const t of [d.totals, ...d.byDay]) {
          expect(t.teacherDaysCheckedIn + t.teacherDaysAbsentExcused + t.teacherDaysAbsentUnexcused).toBe(t.teacherDaysExpected);
        }
        for (const t of d.byTeacher) expect(t.daysCheckedIn + t.daysAbsentExcused + t.daysAbsentUnexcused).toBe(t.daysExpected);
      };

      it('before the school day ends, today is not in the report, nor the days after it', async () => {
        await endsAt13();
        const d = await stats({ from: SUN, to: MON, scope: 'all' }, new Date(`${SUN}T06:00:00Z`)); // 09:00 Riyadh
        expect(d).toMatchObject({ from: SUN, to: MON, days: 0, countedTo: null, byDay: [], byClass: [], byTeacher: [] });
        expect(d.totals).toMatchObject({ lessons: 0, teacherDaysExpected: 0, teacherDaysAbsentUnexcused: 0, studentDays: 0 });
        sumHolds(d);
      });

      it('after the end time, today counts and tomorrow does not', async () => {
        await endsAt13();
        await db().collection('teacherAttendance').insertOne({ schoolId, teacherId: sara, date: at(SUN), checkInAt: new Date(`${SUN}T05:00:00Z`), method: 'location' } as any);
        const d = await stats({ from: SUN, to: MON, scope: 'all' }, new Date(`${SUN}T11:00:00Z`)); // 14:00 Riyadh
        expect(d).toMatchObject({ days: 1, countedTo: SUN });
        expect(d.byDay.map((x: any) => x.date)).toEqual([SUN]);
        // Sara checked in; Noura did not and is absent without a reason.
        expect(d.totals).toMatchObject({ lessons: 4, teacherDaysExpected: 2, teacherDaysCheckedIn: 1, teacherDaysAbsentExcused: 0, teacherDaysAbsentUnexcused: 1 });
        expect(d.byTeacher.find((t: any) => t.name === 'نورة')).toMatchObject({ daysExpected: 1, daysAbsentUnexcused: 1 });
        sumHolds(d);
      });

      it('a period entirely in the future: the empty shape, not an error', async () => {
        await remoteDay(NEXT_SUN, '2026-11-19');
        const d = await stats({ from: NEXT_SUN, to: '2026-11-19' }, new Date(`${SUN}T11:00:00Z`));
        expect(d).toMatchObject({ days: 0, countedTo: null, byDay: [], byClass: [], byTeacher: [] });
        expect(d.totals).toMatchObject({ lessons: 0, lessonsWithLink: null, teacherDaysExpected: 0, teacherDaysAbsentUnexcused: 0, studentAttendanceRate: null });
      });
    });

    describe("each day reads its own term's timetable", () => {
      const term2 = new Types.ObjectId();
      // Term 1 (the fixture's, still the active one) ends on `end1`; term 2
      // starts on 1 December, saved at Riyadh midnight — 21:00 UTC the day
      // before. Its timetable: Reem teaches class A on Sunday and Tuesday.
      const twoTerms = async (end1 = '2026-11-30') => {
        await db().collection('terms').updateOne({ _id: termId }, { $set: { endDate: at(end1) } });
        await db().collection('terms').insertOne({
          _id: term2, schoolId, academicYearId: yearId, name: 'الثاني', order: 2, status: 'upcoming',
          startDate: new Date('2026-11-30T21:00:00Z'), endDate: new Date('2027-01-14T21:00:00Z'),
        } as any);
        await db().collection('lectures').insertMany(
          ['sunday', 'tuesday'].map((dayOfWeek, i) => ({
            schoolId, termId: term2, subjectOfferingId: offering, classId: classA, teacherId: reem, dayOfWeek, slot: 1 + i,
          })) as any,
        );
      };
      const names = (d: any) => d.byTeacher.map((t: any) => t.name).sort();

      it('November reads term 1, December term 2, and a period across both splits by day', async () => {
        await twoTerms();
        // Five Sundays of term 1, four lessons each.
        const nov = await stats({ from: '2026-11-01', to: '2026-11-30', scope: 'all' });
        expect(nov.totals).toMatchObject({ lessons: 20, teachersExpected: 2 });
        expect(names(nov)).toEqual(['سارة', 'نورة']);
        // Four Sundays and five Tuesdays of term 2.
        const dec = await stats({ from: '2026-12-01', to: '2026-12-31', scope: 'all' });
        expect(dec.totals).toMatchObject({ lessons: 9, teachersExpected: 1, teacherDaysExpected: 9 });
        expect(names(dec)).toEqual(['ريم']);

        const across = await stats({ from: '2026-11-25', to: '2026-12-05', scope: 'all' });
        const lessonsOn = Object.fromEntries(across.byDay.filter((x: any) => x.lessons).map((x: any) => [x.date, x.lessons]));
        expect(lessonsOn).toEqual({ '2026-11-29': 4, '2026-12-01': 1 });
        expect(across.totals).toMatchObject({ lessons: 5, teachersExpected: 3, teacherDaysExpected: 3 });
      });

      it('a day between two terms has no lessons and no expected teachers', async () => {
        await twoTerms('2026-11-26'); // Sunday 29 November falls in the break
        const d = await stats({ from: '2026-11-22', to: '2026-12-01', scope: 'all' });
        const day = (date: string) => d.byDay.find((x: any) => x.date === date);
        expect(day('2026-11-22')).toMatchObject({ lessons: 4, teacherDaysExpected: 2 });
        expect(day('2026-11-29')).toMatchObject({ lessons: 0, teachersExpected: 0, teacherDaysExpected: 0, teacherDaysAbsentUnexcused: 0 });
        expect(day('2026-12-01')).toMatchObject({ lessons: 1, teacherDaysExpected: 1 });
      });

      it("no term overlaps the period: the current term's timetable, as before", async () => {
        await twoTerms();
        // A Sunday after both terms: read from term 1, the current one.
        const d = await stats({ from: '2027-03-07', to: '2027-03-07', scope: 'all' }, new Date('2027-06-01T12:00:00Z'));
        expect(d.totals).toMatchObject({ lessons: 4, teachersExpected: 2 });
        expect(names(d)).toEqual(['سارة', 'نورة']);
      });

      it('a termId request still reads that term on every day', async () => {
        await twoTerms();
        const d = await stats({ termId: String(termId), from: '2026-12-01', to: '2026-12-31', scope: 'all' });
        expect(d.totals).toMatchObject({ lessons: 16 });
        expect(names(d)).toEqual(['سارة', 'نورة']);
      });
    });

    it('student attendance: 10 students, 2 days, 3 absences → 85%', async () => {
      await remoteDay(SUN, SUN, [stageA]);
      await remoteDay(NEXT_SUN, NEXT_SUN, [stageA]);
      const ids = Array.from({ length: 10 }, () => new Types.ObjectId());
      await db().collection('students').insertMany(ids.map((_id, i) => ({ _id, schoolId, name: `طالبة ${i}`, classId: classA, isActive: true })) as any);
      await db().collection('attendance').insertMany([
        { schoolId, studentId: ids[0], classId: classA, date: at(SUN) },
        { schoolId, studentId: ids[1], classId: classA, date: at(SUN) },
        { schoolId, studentId: ids[0], classId: classA, date: at(NEXT_SUN) },
        // An ordinary day: not in the remote scope.
        { schoolId, studentId: ids[2], classId: classA, date: at('2026-11-09') },
      ] as any);
      const d = await stats({ from: SUN, to: NEXT_SUN });
      expect(d.totals).toMatchObject({ studentDays: 20, studentAbsences: 3, studentAttendanceRate: 85 });
      expect(d.byClass[0]).toMatchObject({ className: 'أ', students: 10, studentAbsences: 3, studentAttendanceRate: 85 });
    });

    it('attributes transferred students\' absences to their current counted class and deduplicates student-days', async () => {
      await remoteDay(SUN);
      const staying = new Types.ObjectId();
      const movedOne = new Types.ObjectId();
      const movedTwo = new Types.ObjectId();
      await db().collection('students').insertMany([
        { _id: staying, schoolId, name: 'باقية', classId: classA, isActive: true },
        { _id: movedOne, schoolId, name: 'منقولة ١', classId: classB, isActive: true },
        { _id: movedTwo, schoolId, name: 'منقولة ٢', classId: classB, isActive: true },
      ] as any);
      await db().collection('attendance').insertMany([
        { schoolId, studentId: movedOne, classId: classA, date: at(SUN) },
        // A duplicate old-class row must still count as one student absence.
        { schoolId, studentId: movedOne, classId: classA, date: at(SUN) },
        { schoolId, studentId: movedTwo, classId: classA, date: at(SUN) },
      ] as any);

      const checkAttendanceCounts = (report: any) => {
        for (const row of [report.totals, ...report.byDay, ...report.byClass]) {
          expect(row.studentAbsences).toBeLessThanOrEqual(row.studentDays);
          expect(row.studentAbsences).toBeGreaterThanOrEqual(0);
        }
        expect(report.byClass.reduce((sum: number, row: any) => sum + row.studentDays, 0)).toBe(report.totals.studentDays);
        expect(report.byClass.reduce((sum: number, row: any) => sum + row.studentAbsences, 0)).toBe(report.totals.studentAbsences);
        expect(report.byDay.reduce((sum: number, row: any) => sum + row.studentDays, 0)).toBe(report.totals.studentDays);
        expect(report.byDay.reduce((sum: number, row: any) => sum + row.studentAbsences, 0)).toBe(report.totals.studentAbsences);
      };

      const allClasses = await stats({ from: SUN, to: SUN });
      expect(allClasses.totals).toMatchObject({ studentDays: 3, studentAbsences: 2 });
      expect(allClasses.byClass).toEqual([
        expect.objectContaining({ className: 'أ', students: 1, studentDays: 1, studentAbsences: 0 }),
        expect.objectContaining({ className: 'ب', students: 2, studentDays: 2, studentAbsences: 2 }),
      ]);
      checkAttendanceCounts(allClasses);

      const oneStage = await stats({ from: SUN, to: SUN, stageId: String(stageB) });
      expect(oneStage.totals).toMatchObject({ studentDays: 2, studentAbsences: 2 });
      expect(oneStage.byClass).toEqual([
        expect.objectContaining({ className: 'ب', studentDays: 2, studentAbsences: 2 }),
      ]);
      checkAttendanceCounts(oneStage);

      await db().collection('remote_days').deleteMany({});
      await remoteDay(SUN, SUN, [stageB]);
      const oneStageRemoteDay = await stats({ from: SUN, to: SUN });
      expect(oneStageRemoteDay.byDay).toHaveLength(1);
      expect(oneStageRemoteDay.byDay[0]).toMatchObject({ date: SUN, remote: true, studentDays: 2, studentAbsences: 2 });
      expect(oneStageRemoteDay.totals).toMatchObject({ studentDays: 2, studentAbsences: 2 });
      checkAttendanceCounts(oneStageRemoteDay);
    });

    it('interaction: only what happened inside the range counts, and only submitted results', async () => {
      const student = new Types.ObjectId();
      const other = new Types.ObjectId();
      await db().collection('students').insertMany([
        { _id: student, schoolId, name: 'لمى', classId: classA, isActive: true },
        { _id: other, schoolId, name: 'جود', classId: classA, isActive: true },
      ] as any);
      const prepId = new Types.ObjectId();
      await db().collection('preparations').insertOne({ _id: prepId, schoolId, classId: classA, submittedBy: noura, weekOf: at('2026-11-07') } as any);
      const hw = new Types.ObjectId();
      await db().collection('preparation_resources').insertMany([
        { _id: hw, schoolId, preparationId: prepId, type: 'homework', dueAt: new Date('2026-11-11T20:59:00Z') },
        { schoolId, preparationId: prepId, type: 'homework', dueAt: new Date('2026-11-25T20:59:00Z') },
      ] as any);
      await db().collection('homework_submissions').insertMany([
        // 01:00 on Sunday in Riyadh, still Saturday in UTC.
        { schoolId, resourceId: hw, preparationId: prepId, classId: classA, studentId: student, createdAt: new Date('2026-11-07T22:00:00Z') },
        { schoolId, resourceId: hw, preparationId: prepId, classId: classA, studentId: other, createdAt: new Date('2026-11-20T09:00:00Z') },
      ] as any);
      const examId = new Types.ObjectId();
      await db().collection('exams').insertMany([
        { _id: examId, schoolId, classIds: [classA], examType: 'quiz', createdBy: noura, startDate: new Date('2026-11-09T05:00:00Z'), endDate: new Date('2026-11-10T20:00:00Z') },
        { schoolId, classIds: [classA], examType: 'quiz', createdBy: noura, makeupOf: examId, startDate: new Date('2026-11-09T05:00:00Z'), endDate: new Date('2026-11-10T20:00:00Z') },
      ] as any);
      await db().collection('examResults').insertMany([
        { examId, studentId: student, submitted: true, startedAt: new Date('2026-11-09T06:00:00Z') },
        { examId, studentId: other, submitted: false, startedAt: new Date('2026-11-09T06:00:00Z') },
        { examId: new Types.ObjectId(), studentId: other, submitted: true, startedAt: new Date('2026-11-20T06:00:00Z') },
      ] as any);
      await db().collection('dailyTracking').insertMany([
        { schoolId, studentId: student, lectureId: lectures.a1, classId: classA, date: at(SUN), participation: true },
        { schoolId, studentId: other, lectureId: lectures.a1, classId: classA, date: at(SUN), participation: false },
      ] as any);

      const d = await stats({ from: SUN, to: '2026-11-12', scope: 'all' });
      expect(d.totals).toMatchObject({
        homeworkAssigned: 1, homeworkSubmissions: 1, homeworkSubmitters: 1,
        examsOpen: 1, examAttempts: 1, examTakers: 1,
        participationRows: 2, participationRate: 50,
      });
      expect(d.byClass[0]).toMatchObject({ homeworkSubmissions: 1, examAttempts: 1 });
      expect(d.byTeacher.find((t: any) => t.name === 'نورة')).toMatchObject({ homeworkAssigned: 1, examsOpen: 1 });
    });

    it('narrows everything to one stage', async () => {
      await remoteDay(SUN);
      const d = await stats({ from: SUN, to: SUN, stageId: String(stageB) });
      expect(d.totals.lessons).toBe(1);
      expect(d.byClass.map((c: any) => c.className)).toEqual(['ب']);
    });

    it('defaults to the current term', async () => {
      const d = await stats({ scope: 'all' });
      expect(d).toMatchObject({ from: '2026-09-01', to: '2027-01-15' });
    });
  });

  describe('GET /preparation/stats', () => {
    const NOV = { from: '2026-11-01', to: '2026-11-30' };
    const prepStats = (q: any = NOV) => asTenant(() => prep.stats(q)).then((r: any) => r.data);
    const addPrep = async (teacher: Types.ObjectId, weekOf: string, reviewStatus?: string, resources: string[] = []) => {
      const _id = new Types.ObjectId();
      await db().collection('preparations').insertOne({ _id, schoolId, submittedBy: teacher, subject: offering, weekOf: at(weekOf), ...(reviewStatus ? { reviewStatus } : {}) } as any);
      if (resources.length) {
        await db().collection('preparation_resources').insertMany(resources.map((type) => ({ schoolId, preparationId: _id, type })) as any);
      }
    };

    it('counts preparations by status and their resources by their preparation\'s status', async () => {
      await addPrep(sara, '2026-11-07', 'approved', ['activity', 'enrichment']);
      await addPrep(sara, '2026-11-14', 'approved', ['homework']);
      await addPrep(sara, '2026-11-14', 'pending');
      await addPrep(sara, '2026-11-21', undefined, ['activity']); // no status: a draft
      const d = await prepStats();
      const row = d.rows.find((r: any) => r.name === 'سارة');
      expect(row).toMatchObject({
        specialization: 'رياضيات', left: false,
        lessons: { draft: 1, pending: 1, approved: 2, needs_revision: 0 },
        activities: { draft: 1, pending: 0, approved: 1, needs_revision: 0 },
        enrichments: { approved: 1 },
        homework: { approved: 1 },
        quizzes: { draft: 0, pending: 0, approved: 0, needs_revision: 0 },
      });
      expect(d.totals.lessons).toEqual({ draft: 1, pending: 1, approved: 2, needs_revision: 0 });
    });

    it('a preparation belongs to the month its week starts in', async () => {
      await addPrep(sara, '2026-10-31', 'approved'); // most of the week is November
      await addPrep(sara, '2026-11-28', 'approved'); // most of the week is December
      const d = await prepStats();
      expect(d.rows.find((r: any) => r.name === 'سارة').lessons.approved).toBe(1);
    });

    it('does not count a test generated from a preparation, nor a make-up', async () => {
      const base = { schoolId, classIds: [classA], subjectOfferingId: offering, createdBy: sara, startDate: new Date('2026-11-09T05:00:00Z'), endDate: new Date('2026-11-10T05:00:00Z') };
      const standalone = new Types.ObjectId();
      await db().collection('exams').insertMany([
        { ...base, _id: standalone, examType: 'quiz' },
        { ...base, examType: 'quiz', generatedFromPreparation: new Types.ObjectId() },
        { ...base, examType: 'quiz', makeupOf: standalone },
        { ...base, examType: 'final' },
        { ...base, examType: 'quiz', startDate: new Date('2026-12-02T05:00:00Z') },
      ] as any);
      const d = await prepStats();
      expect(d.rows.find((r: any) => r.name === 'سارة').exams).toEqual({ quiz: 1, final: 1, assignment: 0, activity: 0 });
      expect(d.totals.exams.quiz).toBe(1);
    });

    it('lists every teacher, with zeros; a teacher who left only when she has work', async () => {
      await addPrep(huda, '2026-11-07', 'approved');
      const d = await prepStats();
      expect(d.rows.map((r: any) => r.name)).toEqual(['ريم', 'سارة', 'نورة', 'هدى']);
      expect(d.rows.find((r: any) => r.name === 'ريم')).toMatchObject({
        left: false,
        lessons: { draft: 0, pending: 0, approved: 0, needs_revision: 0 },
        exams: { quiz: 0, assignment: 0, activity: 0, final: 0 },
      });
      expect(d.rows.find((r: any) => r.name === 'هدى')).toMatchObject({ left: true, lessons: { approved: 1 } });

      await db().collection('preparations').deleteMany({});
      expect((await prepStats()).rows.map((r: any) => r.name)).not.toContain('هدى');
    });

    it('filters by teacher', async () => {
      await addPrep(sara, '2026-11-07', 'approved');
      const d = await prepStats({ ...NOV, teacherId: String(sara) });
      expect(d.rows.map((r: any) => r.name)).toEqual(['سارة']);
    });
  });

  describe('both', () => {
    it('refuse more than 200 days, and accept 200', async () => {
      const tooLong = { from: '2026-01-01', to: '2026-07-20' }; // 201 days
      await expect(stats(tooLong)).rejects.toBeInstanceOf(BadRequestException);
      await expect(asTenant(() => prep.stats(tooLong))).rejects.toBeInstanceOf(BadRequestException);
      await expect(stats({ from: '2026-01-01', to: '2026-07-19' })).resolves.toMatchObject({ days: 0 });
    });

    it('are for the administration only: a teacher or a student gets 403', () => {
      const guard = new RolesGuard(new Reflector());
      const ctx = (cls: any, handler: any, role: string) =>
        ({
          getHandler: () => handler,
          getClass: () => cls,
          switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
        }) as any;
      for (const [cls, handler] of [
        [RemoteLearningController, RemoteLearningController.prototype.stats],
        [PreparationController, PreparationController.prototype.stats],
      ]) {
        // RolesGuard returning false is Nest's 403.
        expect(guard.canActivate(ctx(cls, handler, 'TEACHER'))).toBe(false);
        expect(guard.canActivate(ctx(cls, handler, 'STUDENT'))).toBe(false);
        for (const role of ['OWNER', 'MANAGER', 'SUPERVISOR', 'SUPER_ADMIN']) {
          expect(guard.canActivate(ctx(cls, handler, role))).toBe(true);
        }
      }
    });
  });
});
