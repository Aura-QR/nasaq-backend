import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { MongooseModule, getConnectionToken } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { School, SchoolSchema } from '../platform/schools/schemas/school.schema';
import { AcademicYear, AcademicYearSchema } from '../academic-years/schemas/academic-year.schema';
import { Term, TermSchema } from '../terms/schemas/term.schema';
import { Class, ClassSchema } from '../classes/schemas/class.schema';
import { Student, StudentSchema } from '../students/schemas/student.schema';
import { Subject, SubjectSchema } from '../subjects/schemas/subject.schema';
import { SubjectOffering, SubjectOfferingSchema } from '../subject-offerings/schemas/subject-offering.schema';
import { Lecture, LectureSchema } from '../lectures/schemas/lecture.schema';
import { DailyTracking, DailyTrackingSchema } from '../daily-tracking/schemas/daily-tracking.schema';
import { Attendance, AttendanceSchema } from '../attendance/schemas/attendance.schema';
import { Exam, ExamSchema } from '../exams/schemas/exam.schema';
import { ExamResult, ExamResultSchema } from '../exams/schemas/exam-result.schema';
import { Project, ProjectSchema } from '../projects/schemas/project.schema';
import { ProjectSubmission, ProjectSubmissionSchema } from '../projects/schemas/project-submission.schema';
import { GradesCriteria, GradesCriteriaSchema } from '../grades-criteria/schemas/grades-criteria.schema';
import { GradeLevel, GradeLevelSchema } from '../grade-levels/schemas/grade-level.schema';
import { Teacher, TeacherSchema } from '../teachers/schemas/teacher.schema';
import { GradeRegisterSheet, GradeRegisterSheetSchema } from './schemas/grade-register-sheet.schema';
import { GradeRegisterService } from './grade-register.service';
import { GradesCriteriaService } from '../grades-criteria/grades-criteria.service';
import { ExamsService } from '../exams/exams.service';
import { DailyTrackingService } from '../daily-tracking/daily-tracking.service';
import { assertGradingSystemMayChange } from './grading-system.util';
import { tenantLocalStorage } from '../tenancy/tenant-storage';

const URI = (process.env.MONGODB_URI || 'mongodb://localhost:27017/nasaq-test').replace(
  /\/([^/?]+)(\?.*)?$/,
  (_m, db, query = '') => `/${db}-grade-register${query}`,
);

/**
 * The ministry grading template: the annual register computed from what
 * teachers already record, typed marks, approval, and promotion from it.
 * See grading-templates-overview.md.
 */
describe('annual register (ministry template)', () => {
  let moduleRef: TestingModule;
  let conn: Connection;
  const m: Record<string, any> = {};
  const schoolId = new Types.ObjectId();
  const yearId = new Types.ObjectId();
  const termId = new Types.ObjectId();
  const gradeId = new Types.ObjectId();
  const classId = new Types.ObjectId();
  const teacherId = new Types.ObjectId();
  const sara = new Types.ObjectId();
  const noura = new Types.ObjectId();
  let continuous: Types.ObjectId; // offering of a continuous subject
  let finalExam: Types.ObjectId; // offering of a final-exam subject

  const asSchool = <T>(fn: () => Promise<T>) =>
    tenantLocalStorage.run({ schoolId: String(schoolId) } as any, fn);
  const owner = { role: 'OWNER', userId: String(new Types.ObjectId()), name: 'المالك' };
  const teacher = { role: 'TEACHER', userId: String(teacherId) };
  const resolver = { resolveClassIds: async () => [String(classId)] };
  let register: GradeRegisterService;

  beforeAll(async () => {
    const models = [
      [School.name, SchoolSchema], [AcademicYear.name, AcademicYearSchema], [Term.name, TermSchema],
      [Class.name, ClassSchema], [Student.name, StudentSchema], [Subject.name, SubjectSchema],
      [SubjectOffering.name, SubjectOfferingSchema], [Lecture.name, LectureSchema],
      [DailyTracking.name, DailyTrackingSchema], [Attendance.name, AttendanceSchema],
      [Exam.name, ExamSchema], [ExamResult.name, ExamResultSchema], [Project.name, ProjectSchema],
      [ProjectSubmission.name, ProjectSubmissionSchema], [GradesCriteria.name, GradesCriteriaSchema],
      [GradeRegisterSheet.name, GradeRegisterSheetSchema], [GradeLevel.name, GradeLevelSchema],
      [Teacher.name, TeacherSchema],
    ] as const;
    moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(URI),
        MongooseModule.forFeature(models.map(([name, schema]) => ({ name, schema }))),
      ],
    }).compile();
    conn = moduleRef.get(getConnectionToken());
    for (const [name] of models) m[name] = conn.models[name];
    register = new GradeRegisterService(
      m.GradeRegisterSheet, m.SubjectOffering, m.Class, m.Student, m.DailyTracking, m.Attendance,
      m.Exam, m.ExamResult, m.Project, m.ProjectSubmission, m.Lecture, m.Term, resolver as any,
    );
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  const day = (n: number) => new Date(Date.UTC(2026, 9, n));
  const past = new Date(Date.now() - 86400000);
  const future = new Date(Date.now() + 86400000);

  beforeEach(async () => {
    for (const model of Object.values(m)) await model.collection.deleteMany({});
    await m.School.collection.insertOne({
      _id: schoolId, name: 'س', slug: `s${Math.random()}`, email: 'a@b.c', subscriptionStatus: 'active',
      settings: { gradingSystem: 'ministry', defaultPassingGrade: 50 },
    });
    await m.AcademicYear.collection.insertOne({ _id: yearId, name: '2026', status: 'active', schoolId });
    await m.Term.collection.insertOne({ _id: termId, academicYearId: yearId, name: 'الأولى', order: 1,
      startDate: day(1), endDate: day(28), status: 'active', schoolId });
    await m.Class.collection.insertOne({ _id: classId, name: 'م1/أ', gradeLevelId: gradeId, academicYearId: yearId,
      gender: 'female', maxCapacity: 30, isActive: true, schoolId });
    await m.Student.collection.insertMany([
      { _id: sara, name: 'سارة', email: 'sara@t.t', classId, isActive: true, schoolId },
      { _id: noura, name: 'نورة', email: 'noura@t.t', classId, isActive: true, schoolId },
    ]);
    const maths = (await m.Subject.collection.insertOne({ subjectName: 'رياضيات', assessmentType: 'continuous', schoolId })).insertedId;
    const science = (await m.Subject.collection.insertOne({ subjectName: 'علوم', assessmentType: 'final_exam', passingGrade: 60, schoolId })).insertedId;
    continuous = (await m.SubjectOffering.collection.insertOne({ subjectId: maths, gradeLevelId: gradeId, termId, schoolId })).insertedId;
    finalExam = (await m.SubjectOffering.collection.insertOne({ subjectId: science, gradeLevelId: gradeId, termId, schoolId })).insertedId;
    await m.Lecture.collection.insertMany([
      { teacherId, classId, subjectOfferingId: continuous, termId, dayOfWeek: 'sunday', slot: 1, schoolId },
      { teacherId, classId, subjectOfferingId: finalExam, termId, dayOfWeek: 'sunday', slot: 2, schoolId },
    ]);
  });

  /** Sara's term in maths: five periods tracked, one of them absent. */
  const saraInMaths = async (offering = continuous) => {
    const rows = [
      { date: day(4), participation: true, homework: true, quizScore: 8, quizMaxScore: 10 },
      { date: day(5), participation: true, homework: true, quizScore: 6, quizMaxScore: 10 },
      { date: day(6), participation: true, homework: false, quizScore: null, quizMaxScore: null },
      { date: day(7), participation: false, homework: false, quizScore: null, quizMaxScore: null },
      // Absent: none of this counts.
      { date: day(8), participation: false, homework: false, quizScore: null, quizMaxScore: null },
    ];
    await m.DailyTracking.collection.insertMany(rows.map((r) => ({
      ...r, studentId: sara, classId, subjectOfferingId: offering, lectureId: new Types.ObjectId(), schoolId,
    })));
    await m.Attendance.collection.insertOne({ studentId: sara, classId, date: day(8), schoolId });
    // An electronic quiz out of 5: Sara 4; Noura never sat it, and it is closed.
    const quiz = (await m.Exam.collection.insertOne({ subjectOfferingId: offering, classIds: [classId], examType: 'quiz',
      grade: 5, endDate: past, schoolId })).insertedId;
    await m.ExamResult.collection.insertOne({ examId: quiz, studentId: sara, startedAt: past, submitted: true, achievedGrade: 4 });
    // Still open: not counted for anyone yet.
    await m.Exam.collection.insertOne({ subjectOfferingId: offering, classIds: [classId], examType: 'quiz',
      grade: 10, endDate: future, schoolId });
  };

  const rowOf = (sheet: any, id: Types.ObjectId) => sheet.data.students.find((s: any) => s.studentId === String(id));

  it('is closed to a school on the flexible system', async () => {
    await m.School.collection.updateOne({ _id: schoolId }, { $set: { 'settings.gradingSystem': 'flexible' } });
    await expect(asSchool(() => register.getSheet(String(classId), String(continuous), owner)))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('works out a continuous subject from tracking and quizzes, absences aside', async () => {
    await saraInMaths();

    const sheet: any = await asSchool(() => register.getSheet(String(classId), String(continuous), owner));
    const row = rowOf(sheet, sara);

    expect(sheet.data.maxScores).toEqual({ performance: 40, written: 60, final: 0 });
    // 4 periods present: participated in 3 (75%), homework in 2 (50%); no tasks → 20 + 20.
    expect(row.performance).toMatchObject({ participationRate: 75, homeworkRate: 50, tasksRate: null, presentPeriods: 4 });
    expect(row.performance.score).toBe(25);
    // Paper 8/10 and 6/10, electronic 4/5: 18 of 25 = 72% of 60.
    expect(row.written).toMatchObject({ rate: 72, count: 3, score: 43.2 });
    expect(row.final).toBeNull();
    expect(row.total).toBe(68.2);
    expect(row.complete).toBe(true);
    expect(row.rating).toEqual({ key: 'acceptable', label: 'مقبول' });

    // Noura: no tracking at all, a closed quiz unsat (0 of 5).
    const noRow = rowOf(sheet, noura);
    expect(noRow.performance.score).toBeNull();
    expect(noRow.written.score).toBe(0);
    expect(noRow.total).toBeNull();
    expect(noRow.complete).toBe(false);
    expect(noRow.rating).toBeNull();
  });

  it('a paper waiting on an essay is not a 0: skipped, and the row is not complete', async () => {
    await saraInMaths();
    // Closed quiz with an essay. Sara's paper waits for the teacher; Noura never sat it.
    const essayQuiz = (await m.Exam.collection.insertOne({ subjectOfferingId: continuous, classIds: [classId], examType: 'quiz',
      grade: 20, endDate: past, schoolId })).insertedId;
    await m.ExamResult.collection.insertOne({ examId: essayQuiz, studentId: sara, startedAt: past, submitted: true,
      status: 'pending_review', achievedGrade: null, percentage: null, passed: null });

    const sheet: any = await asSchool(() => register.getSheet(String(classId), String(continuous), owner));
    const row = rowOf(sheet, sara);
    // Exactly as without the quiz: still 3 written items at 72%, not a 0 out of 20.
    expect(row.written).toMatchObject({ rate: 72, count: 3, score: 43.2 });
    expect(row.complete).toBe(false);
    expect(row.total).toBeNull();
    expect(row.rating).toBeNull();

    // A missing paper after the end date is still 0: Noura's two closed quizzes.
    expect(rowOf(sheet, noura).written).toMatchObject({ count: 2, score: 0 });

    // Once marked, it counts: 16/20 joins the written part and the row completes.
    await m.ExamResult.collection.updateOne({ examId: essayQuiz, studentId: sara },
      { $set: { status: 'graded', achievedGrade: 16, percentage: 80, passed: true } });
    const after: any = await asSchool(() => register.getSheet(String(classId), String(continuous), owner));
    expect(rowOf(after, sara).written).toMatchObject({ count: 4, rate: 75.6 }) // 34 of 45;
    expect(rowOf(after, sara).complete).toBe(true);
  });

  it('a final-exam subject: tasks in the 40, the electronic final scaled to 40, a typed mark wins', async () => {
    await saraInMaths(finalExam);
    const fin = (await m.Exam.collection.insertOne({ subjectOfferingId: finalExam, classIds: [classId], examType: 'final',
      grade: 50, endDate: past, schoolId })).insertedId;
    await m.ExamResult.collection.insertMany([
      { examId: fin, studentId: sara, startedAt: past, submitted: true, achievedGrade: 45 },
      { examId: fin, studentId: noura, startedAt: past, submitted: true, achievedGrade: 10 },
    ]);
    const hw = (await m.Exam.collection.insertOne({ subjectOfferingId: finalExam, classIds: [classId], examType: 'assignment',
      grade: 10, endDate: past, schoolId })).insertedId;
    await m.ExamResult.collection.insertOne({ examId: hw, studentId: sara, startedAt: past, submitted: true, achievedGrade: 8 });
    const project = (await m.Project.collection.insertOne({ subjectOfferingId: finalExam, classIds: [classId], grade: 10,
      dueDate: past, title: 'م', description: '', schoolId })).insertedId;
    await m.ProjectSubmission.collection.insertOne({ projectId: project, studentId: sara, achievedGrade: 6, files: [], schoolId });

    await asSchool(() => register.saveMarks({
      classId: String(classId), subjectOfferingId: String(finalExam),
      finalMarks: [{ studentId: String(noura), score: 30 }],
    }, teacher));
    const sheet: any = await asSchool(() => register.getSheet(String(classId), String(finalExam), owner));
    const row = rowOf(sheet, sara);

    // Tasks 14 of 20 (70%): 15 × 75% + 15 × 50% + 10 × 70% = 25.75
    expect(row.performance).toMatchObject({ tasksRate: 70, score: 25.75 });
    // Written 72% of 20.
    expect(row.written.score).toBe(14.4);
    // 45 of 50 = 90% of 40.
    expect(row.final).toEqual({ score: 36, source: 'electronic', typedBy: null });
    expect(row.total).toBe(76.15);
    // Noura's paper mark replaces her electronic one. The teacher's token
    // carries no name, so only her role shows.
    expect(rowOf(sheet, noura).final).toEqual({
      score: 30, source: 'manual', typedBy: { name: '', role: 'TEACHER', at: expect.any(Date) },
    });
  });

  it('adds a teacher\'s own written item, and checks every typed mark', async () => {
    await saraInMaths();
    const save = (body: any, who: any = teacher) =>
      asSchool(() => register.saveMarks({ classId: String(classId), subjectOfferingId: String(continuous), ...body }, who));

    const sheet: any = await save({ writtenItems: [{ title: 'ورقة عمل', maxScore: 5, marks: [{ studentId: String(sara), score: 5 }] }] });
    // 18 + 5 of 25 + 5 = 23 of 30.
    expect(rowOf(sheet, sara).written).toMatchObject({ count: 4, rate: 76.7 });
    expect(sheet.data.writtenItems).toHaveLength(1);

    await expect(save({ finalMarks: [{ studentId: String(sara), score: 30 }] })).rejects.toThrow('تقويم مستمر');
    await expect(save({ writtenItems: [{ title: 'ب', maxScore: 5, marks: [{ studentId: String(sara), score: 6 }] }] }))
      .rejects.toBeInstanceOf(BadRequestException);
    await expect(save({ writtenItems: [{ title: 'ب', maxScore: 5, marks: [{ studentId: String(new Types.ObjectId()), score: 1 }] }] }))
      .rejects.toThrow('لا تنتمي');
    await expect(save({ writtenItems: [] }, { role: 'TEACHER', userId: String(new Types.ObjectId()) }))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  describe('a part typed by hand', () => {
    const save = (body: any, who: any = teacher, offering = continuous) =>
      asSchool(() => register.saveMarks({ classId: String(classId), subjectOfferingId: String(offering), ...body }, who));
    const mark = (id: Types.ObjectId, score: number | null) => [{ studentId: String(id), score }];

    it('wins over the calculated part, leaves daily tracking alone, and gives way when removed', async () => {
      await saraInMaths();
      const before = await m.DailyTracking.collection.find({}).toArray();

      const typed: any = await save({ performanceMarks: mark(sara, 38), writtenMarks: mark(sara, 50.5) });
      expect(rowOf(typed, sara).performance).toMatchObject({ score: 38, source: 'manual', calculated: 25, participationRate: 75 });
      expect(rowOf(typed, sara).written).toMatchObject({ score: 50.5, source: 'manual', calculated: 43.2 });
      expect(rowOf(typed, sara).total).toBe(88.5);
      // Only Sara's: Noura stays as worked out.
      expect(rowOf(typed, noura).performance).toMatchObject({ score: null, source: 'calculated' });
      expect(await m.DailyTracking.collection.find({}).toArray()).toEqual(before);

      // A later save that does not mention them (the mobile app's) keeps them.
      const other: any = await save({ writtenItems: [{ title: 'ورقة', maxScore: 5 }] });
      expect(rowOf(other, sara).total).toBe(88.5);

      const cleared: any = await save({ performanceMarks: mark(sara, null) });
      expect(rowOf(cleared, sara).performance).toMatchObject({ score: 25, source: 'calculated' });
      expect(rowOf(cleared, sara).written.score).toBe(50.5);
    });

    it('a typed 0 is a mark, not a removal', async () => {
      await saraInMaths();
      const sheet: any = await save({ performanceMarks: mark(sara, 0) });
      expect(rowOf(sheet, sara).performance).toMatchObject({ score: 0, source: 'manual', calculated: 25 });
      expect(rowOf(sheet, sara).total).toBe(43.2);
    });

    it('completes a student with nothing recorded, so the register can be approved', async () => {
      await saraInMaths();
      await save({ performanceMarks: mark(noura, 30), writtenMarks: mark(noura, 45) });
      const approved: any = await asSchool(() => register.approve(String(classId), String(continuous), owner));
      expect(rowOf(approved, noura)).toMatchObject({ total: 75, complete: true });
      await expect(save({ performanceMarks: mark(noura, 40) })).rejects.toBeInstanceOf(ConflictException);
    });

    it('settles a part whose essay is still unmarked, and only that part', async () => {
      await saraInMaths();
      const essay = (await m.Exam.collection.insertOne({ subjectOfferingId: continuous, classIds: [classId], examType: 'quiz',
        grade: 20, endDate: past, schoolId })).insertedId;
      await m.ExamResult.collection.insertOne({ examId: essay, studentId: sara, startedAt: past, submitted: true,
        status: 'pending_review', achievedGrade: null });
      const other: any = await save({ performanceMarks: mark(sara, 38) });
      expect(rowOf(other, sara).complete).toBe(false);
      const typed: any = await save({ writtenMarks: mark(sara, 50) });
      expect(rowOf(typed, sara)).toMatchObject({ complete: true, total: 88 });
    });

    it('checks the maximum of the subject\'s type, the roll, and who is typing', async () => {
      await expect(save({ performanceMarks: mark(sara, 41) })).rejects.toThrow('بين 0 و40');
      await expect(save({ writtenMarks: mark(sara, 61) })).rejects.toThrow('بين 0 و60');
      await expect(save({ writtenMarks: mark(sara, 21) }, teacher, finalExam)).rejects.toThrow('بين 0 و20');
      await expect(save({ performanceMarks: mark(new Types.ObjectId(), 1) })).rejects.toThrow('لا تنتمي');
      await expect(save({ performanceMarks: mark(sara, 1) }, { role: 'TEACHER', userId: String(new Types.ObjectId()) }))
        .rejects.toBeInstanceOf(ForbiddenException);
    });

    it('keeps its share when the school changes the subject\'s type', async () => {
      await save({ writtenMarks: [...mark(sara, 45), ...mark(noura, 30)] });
      await m.SubjectOffering.collection.updateOne({ _id: continuous }, { $set: { assessmentType: 'final_exam' } });
      // 45 of 60 is 15 of 20; Noura's is typed again out of 20.
      const sheet: any = await save({ writtenMarks: mark(noura, 18) });
      expect(rowOf(sheet, sara).written.score).toBe(15);
      expect(rowOf(sheet, noura).written.score).toBe(18);
    });

    it('counts as marks given: the grading system may not change after it', async () => {
      await save({ performanceMarks: mark(sara, 38) });
      await expect(asSchool(() => assertGradingSystemMayChange(conn, String(schoolId)))).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('who typed a mark, and when', () => {
    const hind = { ...teacher, name: 'هند المعلمة' };
    const save = (body: any, who: any, offering = continuous) =>
      asSchool(() => register.saveMarks({ classId: String(classId), subjectOfferingId: String(offering), ...body }, who));
    const read = (offering = continuous) =>
      asSchool(() => register.getSheet(String(classId), String(offering), owner));
    const mark = (id: Types.ObjectId, score: number | null) => [{ studentId: String(id), score }];
    const by = (who: any) => ({ name: who.name ?? '', role: who.role, at: expect.any(Date) });
    // So that a mark stamped again shows a later time.
    const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
    const stored = (offering = continuous) =>
      m.GradeRegisterSheet.collection.findOne({ classId, subjectOfferingId: offering });

    it('returns the name, role and time of whoever typed a part, and stores who she is', async () => {
      await saraInMaths();
      const before = Date.now();
      const sheet: any = await save({ performanceMarks: mark(sara, 32), writtenMarks: mark(sara, 50) }, hind);
      const row = rowOf(sheet, sara);

      expect(row.performance).toMatchObject({ score: 32, source: 'manual', calculated: 25, typedBy: by(hind) });
      expect(row.written).toMatchObject({ score: 50, source: 'manual', calculated: 43.2, typedBy: by(hind) });
      // One time for the whole save, and no user id handed out.
      expect(+row.performance.typedBy.at).toBeGreaterThanOrEqual(before);
      expect(row.written.typedBy.at).toEqual(row.performance.typedBy.at);
      expect(Object.keys(row.performance.typedBy).sort()).toEqual(['at', 'name', 'role']);
      // Calculated parts have no author; a continuous subject still has no final.
      expect(rowOf(sheet, noura).performance).toMatchObject({ source: 'calculated', typedBy: null });
      expect(rowOf(sheet, noura).written).toMatchObject({ source: 'calculated', typedBy: null });
      expect(row.final).toBeNull();

      const doc: any = await stored();
      expect(doc.performanceMarks[0]).toMatchObject({ typedByName: 'هند المعلمة', typedByRole: 'TEACHER', outOf: 40 });
      expect(String(doc.performanceMarks[0].typedBy)).toBe(String(teacherId));

      const fin: any = await save({ finalMarks: mark(sara, 36) }, hind, finalExam);
      expect(rowOf(fin, sara).final).toEqual({ score: 36, source: 'manual', typedBy: by(hind) });
      expect(rowOf(fin, noura).final).toEqual({ score: null, source: null, typedBy: null });
    });

    it('saving one student keeps every other student\'s author and time', async () => {
      await save({
        performanceMarks: [...mark(sara, 30), ...mark(noura, 20)],
        writtenMarks: [...mark(sara, 40), ...mark(noura, 30)],
      }, hind);
      await save({ finalMarks: [...mark(sara, 30), ...mark(noura, 20)] }, hind, finalExam);
      const first: any = await read();
      const firstFinal: any = await read(finalExam);
      await tick();

      const later: any = await save({ performanceMarks: mark(sara, 31), writtenMarks: mark(sara, 41) }, owner);
      const laterFinal: any = await save({ finalMarks: mark(sara, 31) }, owner, finalExam);

      for (const part of ['performance', 'written']) {
        expect(rowOf(later, noura)[part].typedBy).toEqual(by(hind));
        expect(rowOf(later, noura)[part].typedBy).toEqual(rowOf(first, noura)[part].typedBy);
        expect(rowOf(later, sara)[part].typedBy).toEqual(by(owner));
      }
      expect(rowOf(laterFinal, noura).final.typedBy).toEqual(rowOf(firstFinal, noura).final.typedBy);
      expect(rowOf(laterFinal, noura).final.typedBy.name).toBe('هند المعلمة');
      expect(rowOf(laterFinal, sara).final.typedBy).toEqual(by(owner));

      // A save that touches only a written item leaves every author alone.
      const items: any = await save({ writtenItems: [{ title: 'ورقة', maxScore: 5 }] }, owner);
      expect(rowOf(items, noura).performance.typedBy).toEqual(rowOf(first, noura).performance.typedBy);
      expect(rowOf(items, sara).written.typedBy).toEqual(rowOf(later, sara).written.typedBy);
    });

    it('the owner changing a teacher\'s mark becomes its author, at a later time', async () => {
      const first: any = await save({ performanceMarks: mark(sara, 30) }, hind);
      await tick();
      const changed: any = await save({ performanceMarks: mark(sara, 35) }, owner);
      const was = rowOf(first, sara).performance.typedBy;
      const now = rowOf(changed, sara).performance.typedBy;
      expect(now).toEqual(by(owner));
      expect(+now.at).toBeGreaterThan(+was.at);
    });

    it('a mark sent again unchanged keeps its author and time, whoever sends it', async () => {
      await save({ finalMarks: mark(sara, 30) }, hind, finalExam);
      const first: any = await save({ performanceMarks: mark(sara, 30), writtenMarks: mark(sara, 15) }, hind);
      const firstFinal: any = await read(finalExam);
      await tick();

      const again: any = await save({ performanceMarks: mark(sara, 30), writtenMarks: mark(sara, 15) }, owner);
      const againFinal: any = await save({ finalMarks: mark(sara, 30) }, owner, finalExam);
      expect(rowOf(again, sara).performance.typedBy).toEqual(rowOf(first, sara).performance.typedBy);
      expect(rowOf(again, sara).written.typedBy).toEqual(rowOf(first, sara).written.typedBy);
      expect(rowOf(againFinal, sara).final.typedBy).toEqual(rowOf(firstFinal, sara).final.typedBy);
      expect(rowOf(again, sara).performance.typedBy.name).toBe('هند المعلمة');

      // The same score out of another maximum is a different mark: 15 of 60
      // reads 5 of 20 once the subject is a final-exam one, and 15 typed now
      // is 15 of 20.
      await m.SubjectOffering.collection.updateOne({ _id: continuous }, { $set: { assessmentType: 'final_exam' } });
      const retyped: any = await save({ writtenMarks: mark(sara, 15) }, owner);
      expect(rowOf(retyped, sara).written).toMatchObject({ score: 15, typedBy: by(owner) });
    });

    it('a mark from before authors were kept has none, until it is sent again', async () => {
      await m.GradeRegisterSheet.collection.insertOne({
        classId, subjectOfferingId: continuous, schoolId, status: 'draft', finalMarks: [], writtenItems: [],
        performanceMarks: [{ studentId: sara, score: 30, outOf: 40 }, { studentId: noura, score: 20, outOf: 40 }],
        writtenMarks: [{ studentId: sara, score: 45, outOf: 60 }],
      });
      const old: any = await read();
      expect(rowOf(old, sara).performance).toMatchObject({ score: 30, source: 'manual', typedBy: null });
      expect(rowOf(old, sara).written).toMatchObject({ score: 45, source: 'manual', typedBy: null });

      const sent: any = await save({ performanceMarks: mark(sara, 30) }, hind);
      expect(rowOf(sent, sara).performance.typedBy).toEqual(by(hind));
      // Not sent: still no author, and none made up for them.
      expect(rowOf(sent, noura).performance).toMatchObject({ score: 20, source: 'manual', typedBy: null });
      expect(rowOf(sent, sara).written).toMatchObject({ score: 45, typedBy: null });
      const doc: any = await stored();
      const nouras = doc.performanceMarks.find((x: any) => String(x.studentId) === String(noura));
      expect(nouras.typedAt ?? null).toBeNull();
      expect(nouras.typedByName ?? '').toBe('');
    });

    it('removing a mark removes its author with it', async () => {
      await saraInMaths();
      await save({ performanceMarks: mark(sara, 30), writtenMarks: mark(sara, 45) }, hind);
      await save({ finalMarks: mark(sara, 30) }, hind, finalExam);

      const cleared: any = await save({ performanceMarks: mark(sara, null), writtenMarks: mark(sara, null) }, owner);
      expect(rowOf(cleared, sara).performance).toMatchObject({ score: 25, source: 'calculated', typedBy: null });
      expect(rowOf(cleared, sara).written).toMatchObject({ score: 43.2, source: 'calculated', typedBy: null });
      const clearedFinal: any = await save({ finalMarks: mark(sara, null) }, owner, finalExam);
      expect(rowOf(clearedFinal, sara).final).toEqual({ score: null, source: null, typedBy: null });

      // Typed again, it is a new mark with a new author.
      const retyped: any = await save({ performanceMarks: mark(sara, 30) }, owner);
      expect(rowOf(retyped, sara).performance.typedBy).toEqual(by(owner));
    });

    it('an approved register keeps the authors, and the student never sees them', async () => {
      await saraInMaths();
      await save({ performanceMarks: mark(noura, 30), writtenMarks: mark(noura, 45) }, hind);
      await asSchool(() => register.approve(String(classId), String(continuous), owner));

      const frozen: any = await read();
      expect(frozen.data.status).toBe('approved');
      expect(rowOf(frozen, noura).performance.typedBy).toEqual(by(hind));
      expect(rowOf(frozen, noura).written.typedBy).toEqual(by(hind));
      expect(rowOf(frozen, sara).performance.typedBy).toBeNull();
      // Read from the frozen rows, not worked out again.
      const doc: any = await stored();
      const snap = doc.snapshot.find((r: any) => r.studentId === String(noura));
      expect(snap.performance.typedBy).toMatchObject({ name: 'هند المعلمة', role: 'TEACHER' });
      expect(Object.keys(snap.performance.typedBy).sort()).toEqual(['at', 'name', 'role']);

      const mine: any = await asSchool(() => register.myRegister({ role: 'STUDENT', userId: String(noura) }));
      const maths = mine.data.subjects.find((s: any) => s.subjectName === 'رياضيات');
      expect(maths).toMatchObject({ status: 'approved', performance: 30, written: 45, total: 75 });
      expect(JSON.stringify(mine)).not.toContain('typedBy');
      expect(JSON.stringify(mine)).not.toContain('هند');
    });

    it('takes the author from the token, never from the body', async () => {
      const forged = {
        typedBy: String(new Types.ObjectId()), typedByName: 'مزوَّر', typedByRole: 'OWNER', typedAt: '2020-01-01T00:00:00.000Z',
      };
      const sheet: any = await save({
        ...forged,
        performanceMarks: [{ studentId: String(sara), score: 30, ...forged }],
        writtenItems: [{ title: 'ورقة', maxScore: 5, marks: [{ studentId: String(sara), score: 5, ...forged }] }],
      }, hind);
      expect(rowOf(sheet, sara).performance.typedBy).toEqual(by(hind));

      const doc: any = await stored();
      for (const kept of [doc.performanceMarks[0], doc.writtenItems[0].marks[0]]) {
        expect(kept).toMatchObject({ typedByName: 'هند المعلمة', typedByRole: 'TEACHER' });
        expect(String(kept.typedBy)).toBe(String(teacherId));
        expect(+kept.typedAt).toBeGreaterThan(Date.parse('2020-01-02'));
      }

      // Sent again unchanged under a forged author: still hers.
      const again: any = await save({ performanceMarks: [{ studentId: String(sara), score: 30, ...forged }] }, owner);
      expect(rowOf(again, sara).performance.typedBy).toEqual(rowOf(sheet, sara).performance.typedBy);
    });
  });

  it('approves only a complete register, freezes it, locks tracking, and reopens', async () => {
    await saraInMaths();
    await expect(asSchool(() => register.approve(String(classId), String(continuous), owner))).rejects.toThrow('غير مكتملة');

    // Noura gets tracked and sits the quiz.
    await m.DailyTracking.collection.insertOne({ studentId: noura, classId, subjectOfferingId: continuous, date: day(4),
      participation: true, homework: true, lectureId: new Types.ObjectId(), schoolId });
    const quiz = await m.Exam.collection.findOne({ grade: 5 });
    await m.ExamResult.collection.insertOne({ examId: quiz._id, studentId: noura, startedAt: past, submitted: true, achievedGrade: 5 });

    const approved: any = await asSchool(() => register.approve(String(classId), String(continuous), owner));
    expect(approved.data.status).toBe('approved');
    expect(approved.data.approvedByName).toBe('المالك');

    // Frozen: a later change to the records does not move it.
    await m.DailyTracking.collection.updateMany({ studentId: sara }, { $set: { participation: true, homework: true } });
    const frozen: any = await asSchool(() => register.getSheet(String(classId), String(continuous), owner));
    expect(rowOf(frozen, sara).total).toBe(68.2);

    // Tracking for this class and subject is locked; typed marks too.
    const tracking = new DailyTrackingService(m.DailyTracking, m.Lecture, m.Student, m.Attendance, {} as any, undefined, m.GradeRegisterSheet);
    await expect(asSchool(() => (tracking as any).assertRegisterOpen(classId, continuous))).rejects.toBeInstanceOf(ConflictException);
    await expect(asSchool(() => register.saveMarks({ classId: String(classId), subjectOfferingId: String(continuous),
      writtenItems: [{ title: 'ج', maxScore: 5 }] }, teacher))).rejects.toBeInstanceOf(ConflictException);

    await asSchool(() => register.reopen(String(classId), String(continuous), owner));
    await expect(asSchool(() => (tracking as any).assertRegisterOpen(classId, continuous))).resolves.toBeUndefined();
    const live: any = await asSchool(() => register.getSheet(String(classId), String(continuous), owner));
    expect(rowOf(live, sara).total).toBeGreaterThan(68.2);
  });

  it('promotion reads the approved register, and the subject\'s own pass mark', async () => {
    await saraInMaths(finalExam);
    const fin = (await m.Exam.collection.insertOne({ subjectOfferingId: finalExam, classIds: [classId], examType: 'final',
      grade: 40, endDate: past, schoolId })).insertedId;
    await m.ExamResult.collection.insertOne({ examId: fin, studentId: sara, startedAt: past, submitted: true, achievedGrade: 20 });
    await asSchool(() => register.saveMarks({ classId: String(classId), subjectOfferingId: String(finalExam),
      finalMarks: [{ studentId: String(noura), score: 40 }],
      writtenItems: [{ title: 'ت', maxScore: 10, marks: [{ studentId: String(noura), score: 10 }] }] }, teacher));
    await m.DailyTracking.collection.insertOne({ studentId: noura, classId, subjectOfferingId: finalExam, date: day(4),
      participation: true, homework: true, lectureId: new Types.ObjectId(), schoolId });
    await asSchool(() => register.approve(String(classId), String(finalExam), owner));

    const grades = new GradesCriteriaService(
      m.GradesCriteria, m.Subject, {} as any, m.Lecture, m.Exam, m.Project, m.Student, m.Class, m.ExamResult,
      m.ProjectSubmission, {} as any, m.SubjectOffering, m.Term, m.School,
      { getSchoolId: () => String(schoolId) } as any, resolver as any, register,
    );
    const results: any[] = await asSchool(() =>
      grades.calculateStudentYearlySubjectResults(String(sara), String(gradeId), String(yearId), [String(classId)]),
    );

    // Science (final-exam, pass 60): Sara 25 + 14.4 + 20 = 59.4 — fails.
    const science = results.find((r) => r.subjectName === 'علوم');
    expect(science).toMatchObject({ finalGrade: 59.4, passingGrade: 60, passed: false });
    // Maths has no approved register: no mark yet, not a failure.
    expect(results.find((r) => r.subjectName === 'رياضيات')).toMatchObject({ finalGrade: null, passed: null });
  });

  it('lets an exam be set without «معايير الدرجات», and no final on a continuous subject', async () => {
    const exams = new ExamsService(m.Exam, m.GradesCriteria, m.Class, m.Lecture, m.Student, m.ExamResult,
      {} as any, m.SubjectOffering, resolver as any, m.AcademicYear);
    const paper = (offering: Types.ObjectId, examType: string, extra: any = {}) => ({
      subjectOfferingId: String(offering), classIds: [String(classId)], examType: examType as any,
      startDate: new Date(), endDate: future, duration: 30,
      questions: [{ question: 'س', options: ['أ', 'ب'], correctAnswer: 'أ' }], ...extra,
    });

    const quiz: any = await asSchool(() => exams.create(paper(continuous, 'quiz'), teacher));
    expect(quiz.grade ?? (await m.Exam.collection.findOne({})).grade).toBe(10);
    const custom: any = await asSchool(() => exams.create(paper(continuous, 'quiz', { grade: 20 }), teacher));
    expect((await m.Exam.collection.findOne({ _id: new Types.ObjectId(String(custom._id ?? custom.id)) })).grade).toBe(20);

    await expect(asSchool(() => exams.create(paper(continuous, 'final'), teacher))).rejects.toThrow('تقويم مستمر');
    const fin: any = await asSchool(() => exams.create(paper(finalExam, 'final'), teacher));
    expect((await m.Exam.collection.findOne({ _id: new Types.ObjectId(String(fin._id ?? fin.id)) })).grade).toBe(40);
  });

  it('will not switch the grading system once marks exist in the year', async () => {
    await expect(assertGradingSystemMayChange(conn, String(schoolId))).resolves.toBeUndefined();

    // A paper quiz mark on the tracking sheet reads the same under both
    // systems, so it does not lock the switch.
    await m.DailyTracking.collection.insertOne({ studentId: sara, classId, subjectOfferingId: continuous,
      date: past, quizScore: 1, quizMaxScore: 20, schoolId });
    await expect(assertGradingSystemMayChange(conn, String(schoolId))).resolves.toBeUndefined();

    const quiz = (await m.Exam.collection.insertOne({ subjectOfferingId: continuous, classIds: [classId], examType: 'quiz',
      grade: 5, endDate: past, schoolId })).insertedId;
    await m.ExamResult.collection.insertOne({ examId: quiz, studentId: sara, startedAt: past, submitted: true, achievedGrade: 4 });

    await expect(assertGradingSystemMayChange(conn, String(schoolId))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('daily tracking keeps a stored quiz mark when an older app saves without one', () => {
    const resolve = DailyTrackingService.resolveRecord;
    expect(resolve({ studentId: 'a', absent: false, quiz: true } as any).quizScore).toBeUndefined();
    expect(resolve({ studentId: 'a', absent: false, quizScore: null } as any).quizScore).toBeNull();
    expect(resolve({ studentId: 'a', absent: false, quizScore: 7 } as any).quizScore).toBe(7);
    // Absent clears it.
    expect(resolve({ studentId: 'a', absent: true, quizScore: 7 } as any).quizScore).toBeNull();
  });

  it('offers a teacher only her own classes and subjects, current and registered', async () => {
    const other = (await m.Subject.collection.insertOne({ subjectName: 'فنية', assessmentType: null, schoolId })).insertedId;
    const unregistered = (await m.SubjectOffering.collection.insertOne({ subjectId: other, gradeLevelId: gradeId, termId, schoolId })).insertedId;
    await m.Lecture.collection.insertOne({ teacherId, classId, subjectOfferingId: unregistered, termId, dayOfWeek: 'monday', slot: 1, schoolId });

    const forTeacher: any = await asSchool(() => register.options(teacher));
    expect(forTeacher.data.classes).toHaveLength(1);
    expect(forTeacher.data.classes[0].subjects.map((s: any) => s.subjectName).sort()).toEqual(['رياضيات', 'علوم']);

    const stranger: any = await asSchool(() => register.options({ role: 'TEACHER', userId: String(new Types.ObjectId()) }));
    expect(stranger.data.classes).toEqual([]);

    const forOwner: any = await asSchool(() => register.options(owner));
    expect(forOwner.data.classes[0].className).toBe('م1/أ');
  });

  it('the student sees only approved subjects', async () => {
    await saraInMaths();
    const mine: any = await asSchool(() => register.myRegister({ role: 'STUDENT', userId: String(sara) }));
    expect(mine.data.subjects.map((s: any) => [s.subjectName, s.status, s.total])).toEqual(
      expect.arrayContaining([['رياضيات', 'pending', null], ['علوم', 'pending', null]]),
    );
  });
});
