import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { MongooseModule, getConnectionToken } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { AcademicYear, AcademicYearSchema } from '../academic-years/schemas/academic-year.schema';
import { Term, TermSchema } from './schemas/term.schema';
import { Class, ClassSchema } from '../classes/schemas/class.schema';
import { Lecture, LectureSchema } from '../lectures/schemas/lecture.schema';
import { SubjectOffering, SubjectOfferingSchema } from '../subject-offerings/schemas/subject-offering.schema';
import { Subject, SubjectSchema } from '../subjects/schemas/subject.schema';
import { Teacher, TeacherSchema } from '../teachers/schemas/teacher.schema';
import { GradeLevel, GradeLevelSchema } from '../grade-levels/schemas/grade-level.schema';
import { TeacherAssignment, TeacherAssignmentSchema } from '../teacher-assignments/schemas/teacher-assignment.schema';
import { GradesCriteria, GradesCriteriaSchema } from '../grades-criteria/schemas/grades-criteria.schema';
import { TeacherConstraint, TeacherConstraintSchema } from '../teacher-constraints/schemas/teacher-constraint.schema';
import { TermSetupService } from './term-setup.service';
import { LecturesService } from '../lectures/lectures.service';
import { TeacherAssignmentsService } from '../teacher-assignments/teacher-assignments.service';
import { tenantLocalStorage } from '../tenancy/tenant-storage';

const URI = (process.env.MONGODB_URI || 'mongodb://localhost:27017/nasaq-test').replace(
  /\/([^/?]+)(\?.*)?$/,
  (_m, db, query = '') => `/${db}-term-setup${query}`,
);

/**
 * مواهب, December 2026: term two starts 17 January with no subjects, no
 * assignments and no timetable, beside a term one that has all three.
 */
describe('«تجهيز الترم من ترم سابق»', () => {
  let moduleRef: TestingModule;
  let conn: Connection;
  let service: TermSetupService;
  const m: Record<string, any> = {};
  const schoolId = new Types.ObjectId();
  const otherSchool = new Types.ObjectId();
  const asSchool = <T>(fn: () => Promise<T>, id = schoolId) =>
    tenantLocalStorage.run({ schoolId: String(id) } as any, fn);
  const oid = () => new Types.ObjectId();
  let year: Types.ObjectId, t1: Types.ObjectId, t2: Types.ObjectId;
  let classA: Types.ObjectId, classB: Types.ObjectId;
  let maths: Types.ObjectId, arabic: Types.ObjectId;
  let huda: Types.ObjectId, left: Types.ObjectId;
  const grade = oid();
  const mathsSubject = oid();
  const arabicSubject = oid();

  const put = async (model: string, doc: any) =>
    (await m[model].collection.insertOne({ schoolId, ...doc })).insertedId as Types.ObjectId;
  const inTerm = (model: string, termId: any) => m[model].collection.find({ termId }).toArray() as Promise<any[]>;
  const run = (dryRun?: boolean) => asSchool(() => service.prepareFrom(String(t2), String(t1), dryRun));

  beforeAll(async () => {
    const models = [
      [AcademicYear.name, AcademicYearSchema], [Term.name, TermSchema], [Class.name, ClassSchema],
      [Lecture.name, LectureSchema], [SubjectOffering.name, SubjectOfferingSchema], [Subject.name, SubjectSchema],
      [Teacher.name, TeacherSchema], [GradeLevel.name, GradeLevelSchema],
      [TeacherAssignment.name, TeacherAssignmentSchema], [GradesCriteria.name, GradesCriteriaSchema],
      [TeacherConstraint.name, TeacherConstraintSchema],
    ] as const;
    moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(URI),
        MongooseModule.forFeature(models.map(([name, schema]) => ({ name, schema }))),
      ],
      providers: [TermSetupService],
    }).compile();
    conn = moduleRef.get(getConnectionToken());
    service = moduleRef.get(TermSetupService);
    for (const [name] of models) {
      m[name] = conn.models[name];
      await m[name].init();
    }
  });

  afterAll(async () => {
    await conn?.dropDatabase();
    await moduleRef?.close();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    for (const model of Object.values(m)) await model.collection.deleteMany({});
    year = await put('AcademicYear', { name: '1448', status: 'active' });
    t1 = await put('Term', { name: 'الترم الاول', order: 1, status: 'active', academicYearId: year,
      startDate: new Date('2026-08-30'), endDate: new Date('2027-01-07') });
    t2 = await put('Term', { name: 'الترم التاني', order: 2, status: 'upcoming', academicYearId: year,
      startDate: new Date('2027-01-17'), endDate: new Date('2027-07-01') });
    classA = await put('Class', { name: 'أ', academicYearId: year, gradeLevelId: grade, isActive: true });
    classB = await put('Class', { name: 'ب', academicYearId: year, gradeLevelId: grade, isActive: true });
    await put('Subject', { _id: mathsSubject, subjectName: 'رياضيات' });
    await put('Subject', { _id: arabicSubject, subjectName: 'لغتي' });
    huda = await put('Teacher', { name: 'هدى', isActive: true, email: 'h@x.test' });
    left = await put('Teacher', { name: 'غادرت', isActive: false, email: 'l@x.test' });
    maths = await put('SubjectOffering', { subjectId: mathsSubject, gradeLevelId: grade, termId: t1,
      periodsPerWeek: 5, slotPreference: 'early', assessmentType: 'final_exam' });
    arabic = await put('SubjectOffering', { subjectId: arabicSubject, gradeLevelId: grade, termId: t1, periodsPerWeek: 6 });
    await put('TeacherAssignment', { teacherId: huda, subjectOfferingId: maths, classId: null });
    await put('TeacherAssignment', { teacherId: left, subjectOfferingId: arabic, classId: classA });
    await put('GradesCriteria', { subjectOfferingId: maths, final: 40, assignments: 20, assignmentsCount: 2,
      activities: 10, projects: 10, projectsCount: 1, quizzes: 20, quizzesCount: 2 });
    await put('TeacherConstraint', { teacherId: huda, termId: t1, unavailable: [{ day: 'sunday', slots: [1] }], note: '' });
    await put('Lecture', { classId: classA, subjectOfferingId: maths, termId: t1, teacherId: huda,
      dayOfWeek: 'sunday', slot: 2, preparation: [oid()] });
    await put('Lecture', { classId: classB, subjectOfferingId: maths, termId: t1, teacherId: huda,
      dayOfWeek: 'monday', slot: 1, preparation: [] });
    await put('Lecture', { classId: classA, subjectOfferingId: arabic, termId: t1, teacherId: left,
      dayOfWeek: 'sunday', slot: 3, preparation: [] });
  });

  it('reports first and writes nothing by default', async () => {
    const res = await run();
    expect(res.data).toMatchObject({
      dryRun: true, subjects: 2, assignments: 1, gradeDistributions: 1, availability: 1,
      lectures: 3, lecturesWithoutTeacher: 1, classes: 2, keptClasses: [],
    });
    expect(await inTerm('SubjectOffering', t2)).toHaveLength(0);
    expect(await inTerm('Lecture', t2)).toHaveLength(0);
  });

  it('copies the set-up, each period on the new term\'s own subject', async () => {
    await run(false);
    const offerings = await inTerm('SubjectOffering', t2);
    const newMaths = offerings.find((o) => String(o.subjectId) === String(mathsSubject));
    expect(offerings).toHaveLength(2);
    expect(newMaths).toMatchObject({ periodsPerWeek: 5, slotPreference: 'early', assessmentType: 'final_exam' });
    expect(String(newMaths.schoolId)).toBe(String(schoolId));

    const lectures = await inTerm('Lecture', t2);
    expect(lectures).toHaveLength(3);
    const sunday2 = lectures.find((l) => l.dayOfWeek === 'sunday' && l.slot === 2);
    expect(String(sunday2.subjectOfferingId)).toBe(String(newMaths._id));
    expect(String(sunday2.teacherId)).toBe(String(huda));
    // Term one's lesson plans stay in term one.
    expect(sunday2.preparation).toEqual([]);
    expect(await m.GradesCriteria.collection.countDocuments({ subjectOfferingId: newMaths._id, final: 40 })).toBe(1);
    expect(await inTerm('TeacherConstraint', t2)).toHaveLength(1);
  });

  it('a teacher who left gets no periods or subjects next term', async () => {
    await run(false);
    const lectures = await inTerm('Lecture', t2);
    expect(lectures.find((l) => l.slot === 3).teacherId).toBeNull();
    const ids = (await inTerm('SubjectOffering', t2)).map((o) => o._id);
    const rows = await m.TeacherAssignment.collection.find({ subjectOfferingId: { $in: ids } }).toArray();
    expect(rows.map((r: any) => String(r.teacherId))).toEqual([String(huda)]);
  });

  it('leaves term one exactly as it was', async () => {
    const before = await Promise.all(['SubjectOffering', 'Lecture', 'TeacherConstraint'].map((x) => inTerm(x, t1)));
    await run(false);
    const after = await Promise.all(['SubjectOffering', 'Lecture', 'TeacherConstraint'].map((x) => inTerm(x, t1)));
    expect(after).toEqual(before);
  });

  it('pressed twice, adds nothing the second time', async () => {
    await run(false);
    const again = await run(false);
    expect(again.data).toMatchObject({ subjects: 0, assignments: 0, gradeDistributions: 0, availability: 0, lectures: 0 });
    expect(again.data.keptClasses).toEqual(['أ', 'ب']);
    expect(await inTerm('Lecture', t2)).toHaveLength(3);
  });

  it('keeps what the school already set in the new term', async () => {
    const other = await put('Teacher', { name: 'منى', isActive: true, email: 'm@x.test' });
    const own = await put('SubjectOffering', { subjectId: mathsSubject, gradeLevelId: grade, termId: t2, periodsPerWeek: 4 });
    await put('TeacherAssignment', { teacherId: other, subjectOfferingId: own, classId: null });
    // Class أ already has a timetable; huda is busy there on Monday, first period.
    await put('Lecture', { classId: classA, subjectOfferingId: own, termId: t2, teacherId: huda, dayOfWeek: 'monday', slot: 1 });
    const res = await run(false);
    expect(res.data).toMatchObject({ subjects: 1, assignments: 0, lectures: 1, lecturesWithoutTeacher: 1, keptClasses: ['أ'] });
    expect((await m.SubjectOffering.collection.findOne({ _id: own })).periodsPerWeek).toBe(4);
    const b = (await inTerm('Lecture', t2)).find((l) => String(l.classId) === String(classB));
    expect(String(b.subjectOfferingId)).toBe(String(own));
    expect(b.teacherId).toBeNull();
  });

  it('a failure part-way leaves the new term empty, not half set up', async () => {
    jest.spyOn(m.Lecture, 'insertMany').mockRejectedValueOnce(new Error('disk'));
    await expect(run(false)).rejects.toThrow('disk');
    for (const model of ['SubjectOffering', 'TeacherConstraint', 'Lecture']) {
      expect(await inTerm(model, t2)).toHaveLength(0);
    }
    expect(await m.TeacherAssignment.collection.countDocuments({})).toBe(2);
    expect(await m.GradesCriteria.collection.countDocuments({})).toBe(1);
  });

  it('refuses the same term, another year, a closed target and an empty source', async () => {
    const call = (a: any, b: any) => asSchool(() => service.prepareFrom(String(a), String(b)));
    await expect(call(t1, t1)).rejects.toBeInstanceOf(BadRequestException);
    const elsewhere = await put('Term', { name: 'قديم', order: 1, status: 'closed', academicYearId: oid(),
      startDate: new Date('2025-08-30'), endDate: new Date('2026-01-07') });
    await expect(call(t2, elsewhere)).rejects.toThrow('السنة الدراسية نفسها');
    await expect(call(t1, t2)).rejects.toThrow('لا توجد مواد');
    await m.Term.collection.updateOne({ _id: t2 }, { $set: { status: 'closed' } });
    await expect(call(t2, t1)).rejects.toThrow('مغلق');
  });

  it("cannot reach another school's terms", async () => {
    await expect(asSchool(() => service.prepareFrom(String(t2), String(t1), false), otherSchool))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  // Both terms are set up from the day the button is pressed until the year ends.
  describe('with both terms set up, screens show one of them', () => {
    const lectures = () => new LecturesService(m.Lecture, m.Class, m.Teacher, {} as any, m.SubjectOffering,
      m.TeacherAssignment, m.Term, {} as any);
    const assignments = () => new TeacherAssignmentsService(m.TeacherAssignment, m.Teacher, m.Subject, m.GradeLevel, m.SubjectOffering);
    const termsOf = (rows: any[]) => [...new Set(rows.map((r) => String(r.termId?._id ?? r.termId)))];
    const switchToTerm2 = async () => {
      await m.Term.collection.updateOne({ _id: t1 }, { $set: { status: 'closed' } });
      await m.Term.collection.updateOne({ _id: t2 }, { $set: { status: 'active' } });
    };

    beforeEach(() => run(false));

    it('the class and teacher timetables: term one before the switch, term two after', async () => {
      const byClass = () => asSchool(() => lectures().findAll(undefined, String(classA)));
      const byTeacher = () => asSchool(() => lectures().findAll(undefined, undefined, String(huda)));
      for (const rows of [await byClass(), await byTeacher()]) {
        expect(rows).toHaveLength(2);
        expect(termsOf(rows)).toEqual([String(t1)]);
      }
      await switchToTerm2();
      for (const rows of [await byClass(), await byTeacher()]) {
        expect(rows).toHaveLength(2);
        expect(termsOf(rows)).toEqual([String(t2)]);
      }
    });

    it('a teacher\'s exam form lists each subject once; the office still sees both terms', async () => {
      const list = (currentTermOnly: boolean) =>
        asSchool(() => assignments().findAll({ teacherId: String(huda), currentTermOnly }));
      expect(termsOf((await list(true)).map((r: any) => r.subjectOfferingId))).toEqual([String(t1)]);
      expect(await list(false)).toHaveLength(2);
      await switchToTerm2();
      expect(termsOf((await list(true)).map((r: any) => r.subjectOfferingId))).toEqual([String(t2)]);
    });

    it('a term switched on before it was set up keeps showing the timetable there is', async () => {
      const ids = (await inTerm('SubjectOffering', t2)).map((o) => o._id);
      await m.Lecture.collection.deleteMany({ termId: t2 });
      await m.TeacherAssignment.collection.deleteMany({ subjectOfferingId: { $in: ids } });
      await switchToTerm2();
      expect(await asSchool(() => lectures().findAll(undefined, undefined, String(huda)))).toHaveLength(2);
      expect(await asSchool(() => assignments().findAll({ teacherId: String(huda), currentTermOnly: true }))).toHaveLength(1);
    });
  });
});
