import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { MongooseModule, getConnectionToken } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { School, SchoolSchema } from '../platform/schools/schemas/school.schema';
import { AcademicYear, AcademicYearSchema } from '../academic-years/schemas/academic-year.schema';
import { Term, TermSchema } from '../terms/schemas/term.schema';
import { Class, ClassSchema } from '../classes/schemas/class.schema';
import { Subject, SubjectSchema } from '../subjects/schemas/subject.schema';
import { GradeLevel, GradeLevelSchema } from '../grade-levels/schemas/grade-level.schema';
import { SubjectOffering, SubjectOfferingSchema } from '../subject-offerings/schemas/subject-offering.schema';
import { Student, StudentSchema } from '../students/schemas/student.schema';
import { Enrollment, EnrollmentSchema } from '../enrollments/schemas/enrollment.schema';
import { Exam, ExamSchema } from '../exams/schemas/exam.schema';
import { ExamResult, ExamResultSchema } from '../exams/schemas/exam-result.schema';
import { Project, ProjectSchema } from '../projects/schemas/project.schema';
import { ProjectSubmission, ProjectSubmissionSchema } from '../projects/schemas/project-submission.schema';
import { GradesCriteria, GradesCriteriaSchema } from './schemas/grades-criteria.schema';
import { StudentClassResolverService } from '../enrollments/student-class-resolver.service';
import { TenantContextService } from '../tenancy/tenant-context.service';
import { GradesCriteriaService } from './grades-criteria.service';

/*
 * Characterization tests: they pin what GradesCriteriaService does today,
 * messages included, so that moving its code cannot change it unnoticed.
 * bulk-create.spec.ts and student-subjects-term.spec.ts cover bulkCreate and
 * getMySubjects; this file covers the rest.
 */

const URI = 'mongodb://localhost:27017/nasaq-grades-criteria-characterization';

const DAY = 24 * 60 * 60 * 1000;
const id = () => new Types.ObjectId();

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

describe('GradesCriteriaService (characterization)', () => {
  let moduleRef: TestingModule;
  let conn: Connection;
  let service: GradesCriteriaService;
  const m: Record<string, any> = {};
  const tenant = new TenantContextService();

  const schoolA = id();
  const schoolB = id();
  const year = id();
  const term1 = id(); // order 1, finished
  const term2 = id(); // order 2, active
  const science = id();
  const art = id(); // a subject with no distribution at all
  const gradeLevel = id();
  const offering1 = id(); // science, term 1: has the distribution
  const offering2 = id(); // science, term 2: none
  const artOffering = id();
  const classA = id();
  const otherClass = id();
  const reem = id();
  const criteria = id();
  const criteriaB = id(); // school B's

  const asSchool = <T>(fn: () => Promise<T>) => tenant.runWithTenant(String(schoolA), false, fn);
  const weights = {
    final: 40, assignments: 20, assignmentsCount: 2, activities: 10,
    projects: 10, projectsCount: 1, quizzes: 20, quizzesCount: 2,
  };

  async function exam(examType: string, over: Record<string, any> = {}) {
    const doc = {
      _id: id(), schoolId: schoolA, examType, subjectOfferingId: offering1, gradesCriteriaId: criteria,
      classIds: [classA], startDate: new Date(Date.now() - 3 * DAY), endDate: new Date(Date.now() - 2 * DAY),
      makeupOf: null, createdAt: new Date(), ...over,
    };
    await m.Exam.collection.insertOne(doc);
    return doc;
  }

  beforeAll(async () => {
    const models = [
      [School.name, SchoolSchema], [AcademicYear.name, AcademicYearSchema], [Term.name, TermSchema],
      [Class.name, ClassSchema], [Subject.name, SubjectSchema], [GradeLevel.name, GradeLevelSchema],
      [SubjectOffering.name, SubjectOfferingSchema], [Student.name, StudentSchema], [Enrollment.name, EnrollmentSchema],
      [Exam.name, ExamSchema], [ExamResult.name, ExamResultSchema], [Project.name, ProjectSchema],
      [ProjectSubmission.name, ProjectSubmissionSchema], [GradesCriteria.name, GradesCriteriaSchema],
    ] as const;
    moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(URI, { autoIndex: false }),
        MongooseModule.forFeature(models.map(([name, schema]) => ({ name, schema }))),
      ],
    }).compile();
    conn = moduleRef.get(getConnectionToken());
    for (const [name] of models) m[name] = conn.models[name];
    const resolver = new StudentClassResolverService(m.Enrollment, m.Student, m.AcademicYear);
    const unused = {} as any; // the Teacher and Lecture models: no method here reads them
    service = new GradesCriteriaService(
      m.GradesCriteria, m.Subject, unused, unused, m.Exam, m.Project, m.Student, m.Class, m.ExamResult,
      m.ProjectSubmission, m.Enrollment, m.SubjectOffering, m.Term, m.School, tenant, resolver,
    );
  });

  afterAll(async () => {
    await conn?.dropDatabase();
    await moduleRef?.close();
  });

  beforeEach(async () => {
    for (const model of Object.values(m)) await model.collection.deleteMany({});
    const now = Date.now();
    await m.School.collection.insertMany([
      { _id: schoolA, name: 'أ', slug: `a${now}`, settings: {} },
      { _id: schoolB, name: 'ب', slug: `b${now}`, settings: {} },
    ]);
    await m.AcademicYear.collection.insertOne({ _id: year, schoolId: schoolA, name: '2026', status: 'active' });
    await m.Term.collection.insertMany([
      { _id: term1, schoolId: schoolA, academicYearId: year, name: 'الفصل الأول', order: 1, status: 'completed',
        startDate: new Date(now - 200 * DAY), endDate: new Date(now - 100 * DAY) },
      { _id: term2, schoolId: schoolA, academicYearId: year, name: 'الفصل الثاني', order: 2, status: 'active',
        startDate: new Date(now - 50 * DAY), endDate: new Date(now + 50 * DAY) },
    ]);
    await m.Subject.collection.insertMany([
      { _id: science, schoolId: schoolA, subjectName: 'العلوم', subjectCode: 'SCI' },
      { _id: art, schoolId: schoolA, subjectName: 'الفنية', subjectCode: 'ART' },
    ]);
    await m.GradeLevel.collection.insertOne({ _id: gradeLevel, schoolId: schoolA, name: 'الأول', order: 1 });
    await m.SubjectOffering.collection.insertMany([
      { _id: offering1, schoolId: schoolA, subjectId: science, termId: term1, gradeLevelId: gradeLevel },
      { _id: offering2, schoolId: schoolA, subjectId: science, termId: term2, gradeLevelId: gradeLevel },
      { _id: artOffering, schoolId: schoolA, subjectId: art, termId: term2, gradeLevelId: gradeLevel },
    ]);
    await m.GradesCriteria.collection.insertMany([
      { _id: criteria, schoolId: schoolA, subjectOfferingId: offering1, ...weights, passingGrade: 60, createdAt: new Date(now - DAY) },
      { _id: criteriaB, schoolId: schoolB, subjectOfferingId: id(), ...weights, createdAt: new Date(now) },
    ]);
    await m.Class.collection.insertMany([
      { _id: classA, schoolId: schoolA, name: 'أولى/أ', gradeLevelId: gradeLevel },
      { _id: otherClass, schoolId: schoolA, name: 'أولى/ب', gradeLevelId: gradeLevel },
    ]);
    await m.Student.collection.insertOne({ _id: reem, schoolId: schoolA, name: 'ريم', classId: classA });
    await m.Enrollment.collection.insertOne({ schoolId: schoolA, studentId: reem, classId: classA, academicYearId: year, status: 'active' });
  });

  describe('create', () => {
    it('by offering id: answers the distribution with its subject, year and offering', async () => {
      const res: any = await asSchool(() => service.create({ subjectOfferingId: String(offering2), ...weights } as any));

      expect(res).toMatchObject({
        ...weights,
        subjectId: science,
        academicYearId: year,
        subjectOfferingId: offering2,
        schoolId: schoolA,
      });
      expect(res.subjectOffering.subjectId).toMatchObject({ subjectName: 'العلوم', subjectCode: 'SCI' });
      expect(res.subjectOffering.termId).toMatchObject({ name: 'الفصل الثاني', status: 'active', order: 2 });
    });

    it('by subject, term and grade level: finds the one offering', async () => {
      const res: any = await asSchool(() => service.create({
        subjectId: String(science), termId: String(term2), gradeLevelId: String(gradeLevel), ...weights,
      } as any));
      expect(res.subjectOfferingId).toEqual(offering2);
    });

    it.each([
      [{}, BadRequestException, 'يرجى تحديد subjectOfferingId أو subjectId'],
      [{ subjectOfferingId: 'x' }, BadRequestException, 'صيغة معرف subjectOffering غير صحيحة'],
      [{ subjectId: 'x' }, BadRequestException, 'صيغة معرف subject غير صحيحة'],
      [{ subjectId: String(science) }, BadRequestException, 'أكثر من عرض مادة يطابق البيانات المرسلة — يرجى تحديد gradeLevelId و termId'],
      [{ subjectId: String(id()) }, NotFoundException, 'لم يتم العثور على عرض لهذه المادة للسنة والمرحلة المحددتين'],
    ])('refuses %j', async (target, type, message) => {
      const error = await rejection(asSchool(() => service.create({ ...target, ...weights } as any)));
      expect(error).toBeInstanceOf(type);
      expect(error.message).toBe(message);
    });

    it('refuses an unknown offering, a total other than 100, and a second distribution', async () => {
      const unknown = String(id());
      const missing = await rejection(asSchool(() => service.create({ subjectOfferingId: unknown, ...weights } as any)));
      expect(missing).toBeInstanceOf(NotFoundException);
      expect(missing.message).toBe(`عرض المادة (SubjectOffering) ذات المعرف ${unknown} غير موجود`);

      const sum = await rejection(asSchool(() => service.create({ subjectOfferingId: String(offering2), ...weights, final: 30 } as any)));
      expect(sum).toBeInstanceOf(BadRequestException);
      expect(sum.message).toBe('مجموع جميع النسب المئوية للدرجات يجب أن يكون 100 بالضبط. المجموع الحالي: 90');

      const twice = await rejection(asSchool(() => service.create({ subjectOfferingId: String(offering1), ...weights } as any)));
      expect(twice).toBeInstanceOf(BadRequestException);
      expect(twice.message).toBe('معايير التقييم موجودة بالفعل لعرض المادة هذا');
    });
  });

  describe('findOne, filtering and getMyGradesCriteria', () => {
    it('findOne: the distribution, or the exact 400/404', async () => {
      const res: any = await asSchool(() => service.findOne(String(criteria)));
      expect(res).toMatchObject({ _id: criteria, subjectId: science, academicYearId: year, subjectOfferingId: offering1 });

      const bad = await rejection(asSchool(() => service.findOne('x')));
      expect(bad).toBeInstanceOf(BadRequestException);
      expect(bad.message).toBe('صيغة معرف gradesCriteria غير صحيحة');

      const otherSchool = await rejection(asSchool(() => service.findOne(String(criteriaB))));
      expect(otherSchool).toBeInstanceOf(NotFoundException);
      expect(otherSchool.message).toBe(`معايير التقييم ذات المعرف ${criteriaB} غير موجودة`);
    });

    it('filtering: by offering, subject, year or weight; a page when asked; never another school', async () => {
      await asSchool(() => service.create({ subjectOfferingId: String(artOffering), ...weights, final: 50, quizzes: 10 } as any));

      const all: any = await asSchool(() => service.filtering({}));
      expect(all.map((c: any) => String(c.subjectOfferingId)).sort()).toEqual([String(artOffering), String(offering1)].sort());

      const byOffering: any = await asSchool(() => service.filtering({ subjectOfferingId: String(offering1) }));
      expect(byOffering.map((c: any) => String(c._id))).toEqual([String(criteria)]);

      const bySubject: any = await asSchool(() => service.filtering({ subjectId: String(art) }));
      expect(bySubject.map((c: any) => String(c.subjectOfferingId))).toEqual([String(artOffering)]);

      const byYear: any = await asSchool(() => service.filtering({ academicYearId: String(year) }));
      expect(byYear).toHaveLength(2);

      const byWeight: any = await asSchool(() => service.filtering({ final: '50' }));
      expect(byWeight.map((c: any) => String(c.subjectOfferingId))).toEqual([String(artOffering)]);

      const page: any = await asSchool(() => service.filtering({}, { page: 1, limit: 1 }));
      expect(page).toMatchObject({ totalDocs: 2, totalPages: 2 });
      expect(page.data).toHaveLength(1);
    });

    it('getMyGradesCriteria: everything in the school, or one offering, or one subject', async () => {
      const all: any = await asSchool(() => service.getMyGradesCriteria(String(reem)));
      expect(all.message).toBe('تم استرجاع معايير التقييم بنجاح');
      expect(all.data.map((c: any) => String(c._id))).toEqual([String(criteria)]);

      const byOffering: any = await asSchool(() => service.getMyGradesCriteria(String(reem), String(offering2)));
      expect(byOffering.data).toEqual([]);

      const bySubject: any = await asSchool(() => service.getMyGradesCriteria(String(reem), undefined, String(science)));
      expect(bySubject.data.map((c: any) => String(c._id))).toEqual([String(criteria)]);
    });
  });

  describe('update', () => {
    it('changes the passing grade freely; checks the merged total', async () => {
      const res: any = await asSchool(() => service.update(String(criteria), { passingGrade: 70 } as any));
      expect(res.passingGrade).toBe(70);

      const sum = await rejection(asSchool(() => service.update(String(criteria), { final: 50 } as any)));
      expect(sum).toBeInstanceOf(BadRequestException);
      expect(sum.message).toBe('مجموع جميع النسب المئوية للدرجات يجب أن يكون 100 بالضبط. المجموع الحالي: 110');

      const moved: any = await asSchool(() => service.update(String(criteria), { final: 50, quizzes: 10 } as any));
      expect(moved).toMatchObject({ final: 50, quizzes: 10 });
    });

    it('refuses to change a weight or count once that kind of work is set', async () => {
      await exam('quiz');
      const quiz = await rejection(asSchool(() => service.update(String(criteria), { quizzesCount: 3 } as any)));
      expect(quiz).toBeInstanceOf(BadRequestException);
      expect(quiz.message).toBe(
        'لا يمكن تعديل درجة أو عدد الاختبارات القصيرة بعد إنشاء الاختبارات القصيرة لهذه المادة؛ احذفها أولًا ثم عدّل التوزيع',
      );

      await m.Project.collection.insertOne({ schoolId: schoolA, subjectOfferingId: offering1, gradesCriteriaId: criteria, classIds: [classA] });
      const project = await rejection(asSchool(() => service.update(String(criteria), { projectsCount: 2 } as any)));
      expect(project.message).toBe(
        'لا يمكن تعديل درجة أو عدد المشاريع بعد إنشاء المشاريع لهذه المادة؛ احذفها أولًا ثم عدّل التوزيع',
      );

      // The final has no exam yet, so it may still move.
      const res: any = await asSchool(() => service.update(String(criteria), { final: 50, activities: 0 } as any));
      expect(res).toMatchObject({ final: 50, activities: 0 });
    });

    it('moves to another offering unless that one has a distribution', async () => {
      const other: any = await asSchool(() => service.create({ subjectOfferingId: String(artOffering), ...weights } as any));

      const conflict = await rejection(asSchool(() => service.update(String(criteria), { subjectOfferingId: String(artOffering) } as any)));
      expect(conflict).toBeInstanceOf(BadRequestException);
      expect(conflict.message).toBe('معايير التقييم موجودة بالفعل لعرض المادة هذا');

      const moved: any = await asSchool(() => service.update(String(other._id), { subjectOfferingId: String(offering2) } as any));
      expect(moved.subjectOfferingId).toEqual(offering2);
    });

    it("cannot reach another school's distribution", async () => {
      const error = await rejection(asSchool(() => service.update(String(criteriaB), { passingGrade: 1 } as any)));
      expect(error).toBeInstanceOf(NotFoundException);
      expect(error.message).toBe(`معايير التقييم ذات المعرف ${criteriaB} غير موجودة`);
    });
  });

  describe('remove', () => {
    it('refuses while exams or projects hang off it, counting originals only', async () => {
      const original = await exam('quiz');
      await exam('quiz', { makeupOf: original._id });
      await m.Project.collection.insertOne({ schoolId: schoolA, subjectOfferingId: offering1, gradesCriteriaId: criteria, classIds: [classA] });

      const error = await rejection(asSchool(() => service.remove(String(criteria))));
      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toBe('لا يمكن حذف توزيع الدرجات لارتباطه بـ 1 اختبار و1 مشروع؛ احذفها أولًا');
    });

    it('removes an unused distribution; not another school\'s', async () => {
      const res: any = await asSchool(() => service.remove(String(criteria)));
      expect(res.message).toBe(`تم حذف معايير التقييم ذات المعرف ${criteria} بنجاح`);
      expect(String(res.data._id)).toBe(String(criteria));
      expect(await m.GradesCriteria.collection.countDocuments({ _id: criteria })).toBe(0);

      const otherSchool = await rejection(asSchool(() => service.remove(String(criteriaB))));
      expect(otherSchool).toBeInstanceOf(NotFoundException);
      expect(await m.GradesCriteria.collection.countDocuments({ _id: criteriaB })).toBe(1);
    });
  });

  describe("a student's grades", () => {
    beforeEach(async () => {
      const t = (n: number) => new Date(Date.now() - 10 * DAY + n * 1000); // creation order
      // Another class's quiz, created first: it must not take her first slot.
      await exam('quiz', { classIds: [otherClass], createdAt: t(0) });
      const q1 = await exam('quiz', { createdAt: t(1) });
      await exam('quiz', { createdAt: t(2), endDate: new Date(Date.now() + 2 * DAY) }); // not held yet
      const a1 = await exam('assignment', { createdAt: t(3) });
      await exam('final', { createdAt: t(4) }); // closed, no result: missed
      await m.ExamResult.collection.insertMany([
        { schoolId: schoolA, studentId: reem, examId: q1._id, achievedGrade: 8 },
        { schoolId: schoolA, studentId: reem, examId: a1._id, achievedGrade: null },
      ]);
      const project = id();
      await m.Project.collection.insertOne({
        _id: project, schoolId: schoolA, subjectOfferingId: offering1, gradesCriteriaId: criteria,
        classIds: [classA], dueDate: new Date(Date.now() - DAY), createdAt: t(5),
      });
      await m.ProjectSubmission.collection.insertOne({ schoolId: schoolA, projectId: project, studentId: reem, achievedGrade: 9 });
    });

    it('getMyGrades: every slot with its mark, its share and why it reads what it reads', async () => {
      const res: any = await asSchool(() => service.getMyGrades(String(reem), String(offering1)));

      expect(res.message).toBe('تم استرجاع درجات الطالب بنجاح');
      expect(res.data.subjectOffering.subjectId).toMatchObject({ subjectName: 'العلوم' });
      expect(res.data.grades).toEqual({
        final: { grade: 0, total: 40, status: 'missed' },
        assignments: [
          { number: 1, grade: 0, total: 10, status: 'awaiting_grade' },
          { number: 2, grade: 0, total: 10, status: 'not_set' },
        ],
        quizzes: [
          { number: 1, grade: 8, total: 10, status: 'graded' },
          { number: 2, grade: 0, total: 10, status: 'upcoming' },
        ],
        projects: [{ number: 1, grade: 9, total: 10, status: 'graded' }],
        activities: { grade: 0, total: 10, status: 'not_set' },
      });
    });

    it('getMyGrades by subject reads her class\'s grade level; no distribution is a 404', async () => {
      const bySubjectAndTerm: any = await asSchool(() =>
        service.getMyGrades(String(reem), undefined, String(science), undefined, String(term1)));
      expect(bySubjectAndTerm.data.grades.quizzes[0].grade).toBe(8);

      const none = await rejection(asSchool(() => service.getMyGrades(String(reem), String(offering2))));
      expect(none).toBeInstanceOf(NotFoundException);
      expect(none.message).toBe('لا توجد معايير تقييم لهذه المادة');
    });

    it('calculateStudentTermGrade: the sum of her marks; no distribution is zero, not graded', async () => {
      expect(await asSchool(() => service.calculateStudentTermGrade(String(reem), String(offering1)))).toEqual({
        finalGrade: 17, passingGrade: 60, hasGrade: true,
      });
      expect(await asSchool(() => service.calculateStudentTermGrade(String(reem), String(offering2)))).toEqual({
        finalGrade: 0, passingGrade: undefined, hasGrade: false,
      });
    });

    it('calculateStudentYearlySubjectResults: the average of the graded terms against the passing grade', async () => {
      await m.School.collection.updateOne({ _id: schoolA }, { $set: { 'settings.defaultPassingGrade': 55 } });

      const results: any[] = await asSchool(() =>
        service.calculateStudentYearlySubjectResults(String(reem), String(gradeLevel), String(year)));

      expect(results).toEqual(expect.arrayContaining([
        {
          subjectId: String(science), subjectName: 'العلوم', finalGrade: 17,
          passingGrade: 60, passingGradeSource: 'الفصل الأول', passed: false,
          isRequiredForPromotion: true, gradedTermCount: 1, totalTermCount: 2,
        },
        {
          subjectId: String(art), subjectName: 'الفنية', finalGrade: null,
          passingGrade: 55, passingGradeSource: 'إعدادات المدرسة الافتراضية', passed: null,
          isRequiredForPromotion: true, gradedTermCount: 0, totalTermCount: 1,
        },
      ]));
      expect(results).toHaveLength(2);
    });
  });
});
