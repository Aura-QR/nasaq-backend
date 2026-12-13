import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { MongooseModule, getConnectionToken } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { PassThrough } from 'stream';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { School, SchoolSchema } from '../platform/schools/schemas/school.schema';
import { AcademicYear, AcademicYearSchema } from '../academic-years/schemas/academic-year.schema';
import { Term, TermSchema } from '../terms/schemas/term.schema';
import { Class, ClassSchema } from '../classes/schemas/class.schema';
import { Subject, SubjectSchema } from '../subjects/schemas/subject.schema';
import { GradeLevel, GradeLevelSchema } from '../grade-levels/schemas/grade-level.schema';
import { SubjectOffering, SubjectOfferingSchema } from '../subject-offerings/schemas/subject-offering.schema';
import { GradesCriteria, GradesCriteriaSchema } from '../grades-criteria/schemas/grades-criteria.schema';
import { Lecture, LectureSchema } from '../lectures/schemas/lecture.schema';
import { Student, StudentSchema } from '../students/schemas/student.schema';
import { Enrollment, EnrollmentSchema } from '../enrollments/schemas/enrollment.schema';
import { Project, ProjectSchema } from './schemas/project.schema';
import { ProjectSubmission, ProjectSubmissionSchema } from './schemas/project-submission.schema';
import { StudentClassResolverService } from '../enrollments/student-class-resolver.service';
import { tenantLocalStorage } from '../tenancy/tenant-storage';
import { ProjectsService } from './projects.service';

/*
 * Characterization tests: they pin what ProjectsService does today, messages
 * included, so that moving its code cannot change it unnoticed. Where a
 * behaviour looks odd it is still pinned as it is.
 */

const URI = 'mongodb://localhost:27017/nasaq-projects-characterization';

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

describe('ProjectsService (characterization)', () => {
  let moduleRef: TestingModule;
  let conn: Connection;
  let service: ProjectsService;
  const m: Record<string, any> = {};

  // A temporary working folder: the service writes ./uploads relative to it.
  const originalCwd = process.cwd();
  let workDir: string;

  // School A, where every call runs.
  const schoolA = id();
  const yearA = id();
  const termA = id();
  const oldYear = id();
  const oldTerm = id();
  const subject = id();
  const gradeLevel = id();
  const offering = id();
  const oldOffering = id();
  const bareOffering = id(); // no grades criteria
  const classA1 = id();
  const classA2 = id();
  const teacher1 = id(); // teaches the offering in classA1
  const teacher2 = id(); // teaches it in classA2
  const reem = id(); // classA1
  const lama = id(); // classA2
  const criteria = id();
  // School B: same class id as A's first class, so only the school separates them.
  const schoolB = id();
  const projectB = id();

  const asSchool = <T>(fn: () => Promise<T>) =>
    tenantLocalStorage.run({ schoolId: String(schoolA), isAdminContext: false }, fn);
  const teacher = (userId: Types.ObjectId) => ({ role: 'TEACHER', userId: String(userId), schoolId: String(schoolA) });
  const student = (userId: Types.ObjectId) => ({ role: 'STUDENT', userId: String(userId), schoolId: String(schoolA) });
  const owner = { role: 'OWNER', userId: String(id()), schoolId: String(schoolA) };
  const req = { protocol: 'https', host: 'api.test' };

  function upload(name: string, content = 'x') {
    const dir = path.join(workDir, 'incoming');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    return { filename: name, originalname: `original-${name}`, path: file, size: content.length } as Express.Multer.File;
  }

  function zipSink() {
    const res: any = new PassThrough();
    const headers: Record<string, string> = {};
    const chunks: Buffer[] = [];
    res.setHeader = (key: string, value: string) => {
      headers[key] = value;
    };
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    return { res, headers, body: () => Buffer.concat(chunks) };
  }

  const dto = (over: Record<string, any> = {}) => ({
    title: 'مشروع الكسور',
    description: 'وصف',
    dueDate: new Date(Date.now() + 7 * DAY),
    classIds: [String(classA1)],
    subjectOfferingId: String(offering),
    ...over,
  });

  async function insertProject(over: Record<string, any> = {}) {
    const doc = {
      _id: id(),
      schoolId: schoolA,
      title: 'مشروع',
      description: 'وصف',
      grade: 10,
      dueDate: new Date(Date.now() + 7 * DAY),
      classIds: [classA1],
      subjectOfferingId: offering,
      gradesCriteriaId: criteria,
      createdBy: teacher1,
      files: [],
      createdAt: new Date(),
      ...over,
    };
    await m.Project.collection.insertOne(doc);
    return doc;
  }

  beforeAll(async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nasaq-projects-spec-'));
    process.chdir(workDir);
    const models = [
      [School.name, SchoolSchema], [AcademicYear.name, AcademicYearSchema], [Term.name, TermSchema],
      [Class.name, ClassSchema], [Subject.name, SubjectSchema], [GradeLevel.name, GradeLevelSchema],
      [SubjectOffering.name, SubjectOfferingSchema], [GradesCriteria.name, GradesCriteriaSchema],
      [Lecture.name, LectureSchema], [Student.name, StudentSchema], [Enrollment.name, EnrollmentSchema],
      [Project.name, ProjectSchema], [ProjectSubmission.name, ProjectSubmissionSchema],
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
    service = new ProjectsService(
      m.Project, m.ProjectSubmission, m.GradesCriteria, m.Lecture, m.Student, m.Enrollment,
      m.SubjectOffering, resolver, m.AcademicYear,
    );
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    await conn?.dropDatabase();
    await moduleRef?.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    for (const model of Object.values(m)) await model.collection.deleteMany({});
    fs.rmSync(path.join(workDir, 'uploads'), { recursive: true, force: true });
    const now = Date.now();
    await m.School.collection.insertMany([
      { _id: schoolA, name: 'أ', slug: `a${now}`, settings: {} },
      { _id: schoolB, name: 'ب', slug: `b${now}`, settings: {} },
    ]);
    await m.AcademicYear.collection.insertMany([
      { _id: yearA, schoolId: schoolA, name: '2026', status: 'active' },
      { _id: oldYear, schoolId: schoolA, name: '2025', status: 'archived' },
    ]);
    await m.Term.collection.insertMany([
      { _id: termA, schoolId: schoolA, academicYearId: yearA, name: 'الأول', order: 1, status: 'active',
        startDate: new Date(now - 60 * DAY), endDate: new Date(now + 60 * DAY) },
      { _id: oldTerm, schoolId: schoolA, academicYearId: oldYear, name: 'القديم', order: 1, status: 'completed',
        startDate: new Date(now - 400 * DAY), endDate: new Date(now - 300 * DAY) },
    ]);
    await m.Subject.collection.insertOne({ _id: subject, schoolId: schoolA, subjectName: 'الرياضيات', subjectCode: 'MATH' });
    await m.GradeLevel.collection.insertOne({ _id: gradeLevel, schoolId: schoolA, name: 'الأول' });
    await m.SubjectOffering.collection.insertMany([
      { _id: offering, schoolId: schoolA, subjectId: subject, termId: termA, gradeLevelId: gradeLevel },
      { _id: oldOffering, schoolId: schoolA, subjectId: subject, termId: oldTerm, gradeLevelId: gradeLevel },
      { _id: bareOffering, schoolId: schoolA, subjectId: subject, termId: termA, gradeLevelId: gradeLevel },
    ]);
    await m.GradesCriteria.collection.insertOne({
      _id: criteria, schoolId: schoolA, subjectOfferingId: offering,
      final: 40, assignments: 20, activities: 10, projects: 20, projectsCount: 2, quizzes: 10,
    });
    await m.Class.collection.insertMany([
      { _id: classA1, schoolId: schoolA, name: 'أولى/أ', roomNumber: '101', isActive: true },
      { _id: classA2, schoolId: schoolA, name: 'أولى/ب', roomNumber: '102', isActive: true },
    ]);
    await m.Lecture.collection.insertMany([
      { schoolId: schoolA, teacherId: teacher1, subjectOfferingId: offering, classId: classA1, termId: termA, dayOfWeek: 'sunday', slot: 1 },
      { schoolId: schoolA, teacherId: teacher2, subjectOfferingId: offering, classId: classA2, termId: termA, dayOfWeek: 'monday', slot: 1 },
    ]);
    await m.Student.collection.insertMany([
      { _id: reem, schoolId: schoolA, name: 'ريم', schoolEmail: 'reem@s.test', classId: classA1, isActive: true },
      { _id: lama, schoolId: schoolA, name: 'لمى', schoolEmail: 'lama@s.test', classId: classA2, isActive: true },
    ]);
    await m.Enrollment.collection.insertMany([
      { schoolId: schoolA, studentId: reem, classId: classA1, academicYearId: yearA, status: 'active' },
      { schoolId: schoolA, studentId: lama, classId: classA2, academicYearId: yearA, status: 'active' },
    ]);
    // School B: a project on the same class id, created by the same teacher id.
    await m.Project.collection.insertOne({
      _id: projectB, schoolId: schoolB, title: 'مشروع مدرسة أخرى', description: 'و', grade: 10,
      dueDate: new Date(now + 7 * DAY), classIds: [classA1], subjectOfferingId: offering,
      gradesCriteriaId: null, createdBy: teacher1, files: [],
    });
    await m.ProjectSubmission.collection.insertOne({
      schoolId: schoolB, projectId: projectB, studentId: reem, files: [], maxGrade: 10,
    });
  });

  describe('create', () => {
    it("a teacher creates for a class she teaches: the grade is the criteria's projects share per project", async () => {
      const res = await asSchool(() => service.create(dto() as any, req, undefined, teacher(teacher1)));

      expect(res).toMatchObject({
        title: 'مشروع الكسور',
        grade: 10, // projects 20 / projectsCount 2
        gradesCriteriaId: criteria,
        subjectOfferingId: offering,
        classIds: [classA1],
        createdBy: teacher1,
        schoolId: schoolA,
        files: [],
        createdAt: undefined,
        updatedAt: undefined,
      });
      expect(res.subjectOffering.subjectId).toMatchObject({ subjectName: 'الرياضيات', subjectCode: 'MATH' });
      expect(res.subjectOffering.gradeLevelId).toMatchObject({ name: 'الأول' });
      expect(res.gradesCriteria).toMatchObject({ projects: 20, projectsCount: 2 });
      // CLASS_FIELDS selects roomNumber, not the class name.
      expect(res.classes).toEqual([expect.objectContaining({ _id: classA1, roomNumber: '101' })]);
      expect(res.classes[0].name).toBeUndefined();
    });

    it('refuses a class she does not teach that subject in, naming the class', async () => {
      const error = await rejection(asSchool(() =>
        service.create(dto({ classIds: [String(classA1), String(classA2)] }) as any, req, undefined, teacher(teacher1))));

      expect(error).toBeInstanceOf(ForbiddenException);
      expect(error.message).toBe(
        'ليس لديك صلاحية لإنشاء مشاريع للفصول: أولى/ب. يمكنك الإنشاء فقط للفصول التي تدرّس فيها هذه المادة.',
      );
      expect(await m.Project.countDocuments({ schoolId: schoolA })).toBe(0);
    });

    it('an administrator is not checked against the timetable', async () => {
      const res = await asSchool(() => service.create(dto({ classIds: [String(classA2)] }) as any, req, undefined, owner));
      expect(res.classIds).toEqual([classA2]);
    });

    it('refuses an offering without grades criteria, and one whose criteria give projects nothing', async () => {
      const none = await rejection(asSchool(() =>
        service.create(dto({ subjectOfferingId: String(bareOffering) }) as any, req, undefined, owner)));
      expect(none).toBeInstanceOf(BadRequestException);
      expect(none.message).toBe(
        'لا يوجد توزيع درجات لهذه المادة. يجب على إدارة المدرسة تحديد توزيع الدرجات قبل إنشاء المشاريع.',
      );

      await m.GradesCriteria.collection.updateOne({ _id: criteria }, { $set: { projects: 0 } });
      const zero = await rejection(asSchool(() => service.create(dto() as any, req, undefined, owner)));
      expect(zero).toBeInstanceOf(BadRequestException);
      expect(zero.message).toBe('هذه المادة غير مكونة للمشاريع في معايير التقييم لهذا العام الدراسي');
    });

    it('refuses a project beyond projectsCount for a class', async () => {
      await asSchool(() => service.create(dto() as any, req, undefined, owner));
      await asSchool(() => service.create(dto() as any, req, undefined, owner));

      const error = await rejection(asSchool(() => service.create(dto() as any, req, undefined, owner)));
      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toBe('اكتمل عدد المشاريع المحدد لهذه المادة (2) في أحد الفصول المختارة');
    });

    it('refuses an unknown offering and one of a past year', async () => {
      const unknown = await rejection(asSchool(() =>
        service.create(dto({ subjectOfferingId: String(id()) }) as any, req, undefined, owner)));
      expect(unknown).toBeInstanceOf(NotFoundException);
      expect(unknown.message).toBe('المادة غير موجودة في هذا الصف والفصل الدراسي');

      const past = await rejection(asSchool(() =>
        service.create(dto({ subjectOfferingId: String(oldOffering) }) as any, req, undefined, owner)));
      expect(past).toBeInstanceOf(BadRequestException);
      expect(past.message).toBe('هذه المادة تابعة لعام دراسي غير العام الحالي؛ اختر مادة العام الدراسي الحالي');
    });

    it('under the ministry template there are no criteria: the grade is what was sent, else 10', async () => {
      await m.School.collection.updateOne({ _id: schoolA }, { $set: { 'settings.gradingSystem': 'ministry' } });

      const given = await asSchool(() =>
        service.create(dto({ subjectOfferingId: String(bareOffering), grade: 15 }) as any, req, undefined, owner));
      expect(given).toMatchObject({ grade: 15, gradesCriteriaId: null });

      const defaulted = await asSchool(() =>
        service.create(dto({ subjectOfferingId: String(bareOffering) }) as any, req, undefined, owner));
      expect(defaulted).toMatchObject({ grade: 10, gradesCriteriaId: null });
    });

    it('moves the uploaded files under uploads/projects/<id> and answers with their URLs', async () => {
      const res = await asSchool(() =>
        service.create(dto() as any, req, [upload('brief.pdf', 'brief')], teacher(teacher1)));

      const folder = path.join('uploads', 'projects', String(res._id));
      expect(fs.readFileSync(path.join(folder, 'brief.pdf'), 'utf8')).toBe('brief');
      expect(res.files).toEqual([
        expect.objectContaining({
          filename: 'brief.pdf',
          originalName: 'original-brief.pdf',
          size: 5,
          url: `https://api.test/uploads/projects/${res._id}/brief.pdf`,
        }),
      ]);
    });
  });

  describe('findOne', () => {
    it('returns the project with file URLs, relative without a request', async () => {
      const project = await insertProject({ files: [{ filename: 'a.pdf', originalName: 'a', path: 'p', size: 1 }] });

      const withHost = await asSchool(() => service.findOne(String(project._id), req));
      expect(withHost.files[0].url).toBe(`https://api.test/uploads/projects/${project._id}/a.pdf`);

      const noHost = await asSchool(() => service.findOne(String(project._id), undefined));
      expect(noHost.files[0].url).toBe(`/uploads/projects/${project._id}/a.pdf`);
    });

    it("cannot see another school's project", async () => {
      const error = await rejection(asSchool(() => service.findOne(String(projectB), req)));
      expect(error).toBeInstanceOf(NotFoundException);
      expect(error.message).toBe(`المشروع ذو المعرف ${projectB} غير موجود`);
    });
  });

  describe('getMyProjects', () => {
    it("lists the student's current class's projects with her submission and mark, newest first", async () => {
      const older = await insertProject({ title: 'أقدم', createdAt: new Date(Date.now() - DAY) });
      const newer = await insertProject({ title: 'أحدث' });
      await insertProject({ title: 'للفصل الآخر', classIds: [classA2] });
      await m.ProjectSubmission.collection.insertOne({
        schoolId: schoolA, projectId: older._id, studentId: reem, files: [], maxGrade: 10, achievedGrade: 8,
      });

      const res: any = await asSchool(() => service.getMyProjects(String(reem)));

      expect(res.message).toBe('تم استرجاع مشاريع الطالب بنجاح');
      expect(res.totalDocs).toBeUndefined();
      expect(res.data.map((p: any) => [p.title, p.hasSubmitted, p.achievedGrade])).toEqual([
        ['أحدث', false, null],
        ['أقدم', true, 8],
      ]);
      expect(res.data.map((p: any) => String(p._id))).toEqual([String(newer._id), String(older._id)]);
    });

    it('filters by status and paginates', async () => {
      await insertProject({ title: 'قادم' });
      await insertProject({ title: 'متأخر', dueDate: new Date(Date.now() - DAY) });

      const upcoming: any = await asSchool(() => service.getMyProjects(String(reem), { status: 'upcoming' }));
      expect(upcoming.data.map((p: any) => p.title)).toEqual(['قادم']);
      const overdue: any = await asSchool(() => service.getMyProjects(String(reem), { status: 'overdue' }));
      expect(overdue.data.map((p: any) => p.title)).toEqual(['متأخر']);

      const page: any = await asSchool(() => service.getMyProjects(String(reem), {}, { page: 1, limit: 1 }));
      expect(page).toMatchObject({ totalDocs: 2, totalPages: 2 });
      expect(page.data).toHaveLength(1);
    });

    it('an unknown student is a 404; a student with no class gets an empty page', async () => {
      const error = await rejection(asSchool(() => service.getMyProjects(String(id()))));
      expect(error).toBeInstanceOf(NotFoundException);
      expect(error.message).toBe('الطالب غير موجود');

      const loner = id();
      await m.Student.collection.insertOne({ _id: loner, schoolId: schoolA, name: 'وحيدة' });
      expect(await asSchool(() => service.getMyProjects(String(loner)))).toEqual({
        message: 'تم استرجاع مشاريع الطالب بنجاح', data: [], totalDocs: 0, totalPages: 0,
      });
    });

    it("never lists another school's project, though it names her class id", async () => {
      const res: any = await asSchool(() => service.getMyProjects(String(reem)));
      expect(res.data).toEqual([]);
    });
  });

  describe('getTeacherProjects', () => {
    it("her own projects, this year's only unless an offering is named", async () => {
      await insertProject({ title: 'هذا العام' });
      await insertProject({ title: 'العام الماضي', subjectOfferingId: oldOffering });
      await insertProject({ title: 'لمعلمة أخرى', createdBy: teacher2 });

      const res: any = await asSchool(() => service.getTeacherProjects(String(teacher1), {}, {}, req));
      expect(res.message).toBe('تم استرجاع مشاريع المعلم بنجاح');
      expect(res.data.map((p: any) => p.title)).toEqual(['هذا العام']);

      const named: any = await asSchool(() =>
        service.getTeacherProjects(String(teacher1), { subjectOfferingId: String(oldOffering) }, {}, req));
      expect(named.data.map((p: any) => p.title)).toEqual(['العام الماضي']);

      const byYear: any = await asSchool(() =>
        service.getTeacherProjects(String(teacher1), { academicYearId: String(oldYear) }, {}, req));
      expect(byYear.data.map((p: any) => p.title)).toEqual(['العام الماضي']);
    });

    it('filters by class and paginates; file URLs always start with the base URL', async () => {
      await insertProject({ title: 'أ', files: [{ filename: 'f.pdf', originalName: 'f', path: 'p', size: 1 }] });
      await insertProject({ title: 'ب', classIds: [classA2] });

      const res: any = await asSchool(() =>
        service.getTeacherProjects(String(teacher1), { classIds: String(classA1) }, { page: 1, limit: 10 }, undefined));
      expect(res).toMatchObject({ totalDocs: 1, totalPages: 1 });
      // No request: the base URL is '' and the URL is relative.
      expect(res.data[0].files[0].url).toBe(`/uploads/projects/${res.data[0]._id}/f.pdf`);
    });
  });

  describe('filtering', () => {
    it('a teacher sees her own, an administrator the whole school; never another school', async () => {
      await insertProject({ title: 'للمعلمة الأولى' });
      await insertProject({ title: 'للمعلمة الثانية', createdBy: teacher2 });

      const mine: any = await asSchool(() => service.filtering({}, req, {}, teacher(teacher1)));
      expect(mine.map((p: any) => p.title)).toEqual(['للمعلمة الأولى']);

      const all: any = await asSchool(() => service.filtering({}, req, {}, owner));
      expect(all.map((p: any) => p.title).sort()).toEqual(['للمعلمة الأولى', 'للمعلمة الثانية']);
    });

    it('matches the title loosely and paginates into { data, totalDocs, totalPages }', async () => {
      await insertProject({ title: 'Fractions project' });
      await insertProject({ title: 'Other' });

      const res: any = await asSchool(() => service.filtering({ title: 'fraction', page: 1, limit: 5 }, req, { page: 1, limit: 5 }, owner));
      expect(res).toMatchObject({ totalDocs: 1, totalPages: 1 });
      expect(res.data.map((p: any) => p.title)).toEqual(['Fractions project']);
    });
  });

  describe('update', () => {
    it('only the teacher who created it may change it', async () => {
      const project = await insertProject();

      const error = await rejection(asSchool(() =>
        service.update(String(project._id), { title: 'x' }, req, undefined, teacher(teacher2))));
      expect(error).toBeInstanceOf(ForbiddenException);
      expect(error.message).toBe('ليس لديك صلاحية لتحديث هذا المشروع. يمكنك فقط تحديث المشاريع التي قمت بإنشائها.');

      const res = await asSchool(() =>
        service.update(String(project._id), { title: 'عنوان جديد' }, req, undefined, teacher(teacher1)));
      expect(res.title).toBe('عنوان جديد');
    });

    it('checks the timetable when classes and offering change together, and relinks the criteria', async () => {
      const project = await insertProject({ gradesCriteriaId: null });

      const error = await rejection(asSchool(() =>
        service.update(String(project._id), { classIds: [String(classA2)], subjectOfferingId: String(offering) }, req, undefined, teacher(teacher1))));
      expect(error).toBeInstanceOf(ForbiddenException);

      const res = await asSchool(() =>
        service.update(String(project._id), { subjectOfferingId: String(offering) }, req, undefined, teacher(teacher1)));
      expect(res.gradesCriteriaId).toEqual(criteria);
    });

    it('appends uploaded files', async () => {
      const project = await insertProject({ files: [{ filename: 'old.pdf', originalName: 'o', path: 'p', size: 1 }] });

      const res = await asSchool(() =>
        service.update(String(project._id), {}, req, [upload('new.pdf')], owner));
      expect(res.files.map((f: any) => f.filename)).toEqual(['old.pdf', 'new.pdf']);
      expect(fs.existsSync(path.join('uploads', 'projects', String(project._id), 'new.pdf'))).toBe(true);
    });

    it("cannot reach another school's project", async () => {
      const error = await rejection(asSchool(() => service.update(String(projectB), { title: 'x' }, req, undefined, owner)));
      expect(error).toBeInstanceOf(NotFoundException);
      expect(error.message).toBe(`المشروع ذو المعرف ${projectB} غير موجود`);
    });
  });

  describe('delete', () => {
    it('deletes its own project and its folder', async () => {
      const project = await insertProject();
      const folder = path.join('uploads', 'projects', String(project._id));
      fs.mkdirSync(folder, { recursive: true });

      const res: any = await asSchool(() => service.delete(String(project._id), teacher(teacher1)));
      expect(res.message).toBe('تم حذف المشروع بنجاح');
      expect(String(res.data._id)).toBe(String(project._id));
      expect(fs.existsSync(folder)).toBe(false);
      expect(await m.Project.collection.countDocuments({ _id: project._id })).toBe(0);
    });

    it("refuses another teacher's project, and one students have handed in", async () => {
      const project = await insertProject();
      const notMine = await rejection(asSchool(() => service.delete(String(project._id), teacher(teacher2))));
      expect(notMine).toBeInstanceOf(ForbiddenException);
      expect(notMine.message).toBe('ليس لديك صلاحية لحذف هذا المشروع. يمكنك فقط حذف المشاريع التي قمت بإنشائها.');

      await m.ProjectSubmission.collection.insertOne({ schoolId: schoolA, projectId: project._id, studentId: reem, files: [] });
      const submitted = await rejection(asSchool(() => service.delete(String(project._id), owner)));
      expect(submitted).toBeInstanceOf(BadRequestException);
      expect(submitted.message).toBe('لا يمكن حذف مشروع سلّمه الطلاب؛ تسليماتهم ودرجاتهم محفوظة عليه');
    });

    it("cannot delete another school's project", async () => {
      const error = await rejection(asSchool(() => service.delete(String(projectB), owner)));
      expect(error).toBeInstanceOf(NotFoundException);
      expect(await m.Project.collection.countDocuments({ _id: projectB })).toBe(1);
    });
  });

  describe('addFiles and removeFile', () => {
    it('adds files to its own project; no files is a 404', async () => {
      const project = await insertProject();

      const none = await rejection(asSchool(() => service.addFiles(String(project._id), req, [], owner)));
      expect(none).toBeInstanceOf(NotFoundException);
      expect(none.message).toBe('لم يتم توفير ملفات');

      const notMine = await rejection(asSchool(() => service.addFiles(String(project._id), req, [upload('a.pdf')], teacher(teacher2))));
      expect(notMine).toBeInstanceOf(ForbiddenException);
      expect(notMine.message).toBe('ليس لديك صلاحية لإضافة ملفات لهذا المشروع');

      const res: any = await asSchool(() => service.addFiles(String(project._id), req, [upload('a.pdf')], teacher(teacher1)));
      expect(res.message).toBe('تم إضافة الملفات بنجاح');
      expect(res.data.files).toEqual([
        expect.objectContaining({ filename: 'a.pdf', url: `https://api.test/uploads/projects/${project._id}/a.pdf` }),
      ]);
    });

    it('removes a named file from the project and the disk', async () => {
      const project = await insertProject();
      await asSchool(() => service.addFiles(String(project._id), req, [upload('a.pdf'), upload('b.pdf')], owner));
      const onDisk = path.join('uploads', 'projects', String(project._id), 'a.pdf');
      expect(fs.existsSync(onDisk)).toBe(true);

      const missing = await rejection(asSchool(() => service.removeFile(String(project._id), 'zzz.pdf', owner, req)));
      expect(missing).toBeInstanceOf(NotFoundException);
      expect(missing.message).toBe('الملف zzz.pdf غير موجود في المشروع');

      const notMine = await rejection(asSchool(() => service.removeFile(String(project._id), 'a.pdf', teacher(teacher2), req)));
      expect(notMine).toBeInstanceOf(ForbiddenException);
      expect(notMine.message).toBe('ليس لديك صلاحية لإزالة ملفات من هذا المشروع');

      const res: any = await asSchool(() => service.removeFile(String(project._id), 'a.pdf', owner, req));
      expect(res.message).toBe('تم إزالة الملف a.pdf بنجاح');
      expect(res.data.files.map((f: any) => f.filename)).toEqual(['b.pdf']);
      expect(fs.existsSync(onDisk)).toBe(false);
    });
  });

  describe('downloadProjectFiles', () => {
    it("streams the project's folder as a zip", async () => {
      const project = await insertProject({ title: 'Science Fair!' });
      await asSchool(() => service.addFiles(String(project._id), req, [upload('a.pdf', 'hello')], owner));
      const sink = zipSink();

      await asSchool(() => service.downloadProjectFiles(String(project._id), student(reem), sink.res));

      expect(sink.headers).toEqual({
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="project_science_fair__${project._id}.zip"`,
      });
      expect(sink.body().subarray(0, 2).toString()).toBe('PK');
    });

    it("refuses a student of another class, and a project without files", async () => {
      const project = await insertProject();

      const other = await rejection(asSchool(() => service.downloadProjectFiles(String(project._id), student(lama), zipSink().res)));
      expect(other).toBeInstanceOf(ForbiddenException);
      expect(other.message).toBe('هذا المشروع ليس مسنداً لفصلك');

      const empty = await rejection(asSchool(() => service.downloadProjectFiles(String(project._id), owner, zipSink().res)));
      expect(empty).toBeInstanceOf(NotFoundException);
      expect(empty.message).toBe('لا توجد ملفات لهذا المشروع');
    });
  });

  describe('submissions', () => {
    it('a student of the class hands in files; the same filename replaces the earlier one', async () => {
      const project = await insertProject();

      const first: any = await asSchool(() => service.submitFiles(String(project._id), student(reem), [upload('work.pdf', 'v1')], req));
      expect(first.message).toBe('تم رفع الملفات بنجاح');
      expect(first.data).toMatchObject({ maxGrade: 10, files: [expect.objectContaining({
        filename: 'work.pdf', url: `https://api.test/uploads/submissions/${project._id}/${reem}/work.pdf`,
      })] });

      const again: any = await asSchool(() => service.submitFiles(String(project._id), student(reem), [upload('work.pdf', 'v2')], req));
      expect(again.data.files).toHaveLength(1);
      expect(fs.readFileSync(path.join('uploads', 'submissions', String(project._id), String(reem), 'work.pdf'), 'utf8')).toBe('v2');
    });

    it('only a student of the class, before the due date, with files, and not once marked', async () => {
      const project = await insertProject();
      const late = await insertProject({ dueDate: new Date(Date.now() - DAY) });
      // Each call starts only when it is awaited. Started together, a call
      // that failed while an earlier one was still awaited had no handler yet.
      const cases: [() => Promise<unknown>, any, string][] = [
        [() => asSchool(() => service.submitFiles(String(project._id), owner, [upload('a')], req)), ForbiddenException, 'تسليم المشاريع متاح للطلاب فقط'],
        [() => asSchool(() => service.submitFiles(String(project._id), student(lama), [upload('a')], req)), ForbiddenException, 'هذا المشروع غير مخصص لفصلك'],
        [() => asSchool(() => service.submitFiles(String(late._id), student(reem), [upload('a')], req)), BadRequestException, 'انتهى الوقت المحدد لتسليم هذا المشروع'],
        [() => asSchool(() => service.submitFiles(String(project._id), student(reem), [], req)), BadRequestException, 'لم يتم توفير ملفات'],
      ];
      for (const [call, type, message] of cases) {
        const error = await rejection(call());
        expect(error).toBeInstanceOf(type);
        expect(error.message).toBe(message);
      }

      await m.ProjectSubmission.collection.insertOne({ schoolId: schoolA, projectId: project._id, studentId: reem, files: [], achievedGrade: 7 });
      const marked = await rejection(asSchool(() => service.submitFiles(String(project._id), student(reem), [upload('a')], req)));
      expect(marked).toBeInstanceOf(BadRequestException);
      expect(marked.message).toBe('قُيّم هذا التسليم؛ لا يمكن تعديله');
    });

    it('deletes a file from her own submission', async () => {
      const project = await insertProject();
      const none = await rejection(asSchool(() => service.deleteSubmissionFile(String(project._id), student(reem), 'a.pdf')));
      expect(none).toBeInstanceOf(NotFoundException);
      expect(none.message).toBe('لا يوجد تقديم لهذا الطالب');

      await asSchool(() => service.submitFiles(String(project._id), student(reem), [upload('a.pdf')], req));
      const missing = await rejection(asSchool(() => service.deleteSubmissionFile(String(project._id), student(reem), 'b.pdf')));
      expect(missing).toBeInstanceOf(NotFoundException);
      expect(missing.message).toBe('الملف b.pdf غير موجود');

      expect(await asSchool(() => service.deleteSubmissionFile(String(project._id), student(reem), 'a.pdf'))).toEqual({
        message: 'تم حذف الملف a.pdf بنجاح',
      });
    });

    it('getMySubmission: null before handing in, the submission after', async () => {
      const project = await insertProject();
      expect(await asSchool(() => service.getMySubmission(String(project._id), String(reem), req))).toEqual({
        message: 'لم تقم بتقديم هذا المشروع بعد', data: null,
      });

      await asSchool(() => service.submitFiles(String(project._id), student(reem), [upload('a.pdf')], req));
      const res: any = await asSchool(() => service.getMySubmission(String(project._id), String(reem), req));
      expect(res.message).toBe('تم استرجاع تقديمك بنجاح');
      expect(res.data.files[0].url).toBe(`https://api.test/uploads/submissions/${project._id}/${reem}/a.pdf`);
    });

    it('listSubmissions: for a teacher of the subject in one of its classes, or an administrator', async () => {
      const project = await insertProject();
      await asSchool(() => service.submitFiles(String(project._id), student(reem), [upload('a.pdf')], req));

      const stranger = await rejection(asSchool(() => service.listSubmissions(String(project._id), teacher(id()), req)));
      expect(stranger).toBeInstanceOf(ForbiddenException);
      expect(stranger.message).toBe('ليس لديك صلاحية لعرض تقديمات هذا المشروع');

      for (const user of [teacher(teacher1), owner]) {
        const res: any = await asSchool(() => service.listSubmissions(String(project._id), user, req));
        expect(res.message).toBe('تم استرجاع التقديمات بنجاح');
        expect(res.data).toHaveLength(1);
        expect(res.data[0].studentId).toMatchObject({ name: 'ريم', schoolEmail: 'reem@s.test' });
      }

      const otherSchool = await rejection(asSchool(() => service.listSubmissions(String(projectB), owner, req)));
      expect(otherSchool).toBeInstanceOf(NotFoundException);
      expect(otherSchool.message).toBe('المشروع غير موجود');
    });

    it('listSubmissionsBySubjectAndClass: validates the ids and the timetable', async () => {
      const project = await insertProject();
      await asSchool(() => service.submitFiles(String(project._id), student(reem), [upload('a.pdf')], req));

      const badOffering = await rejection(asSchool(() => service.listSubmissionsBySubjectAndClass(String(teacher1), 'x', String(classA1), req)));
      expect(badOffering.message).toBe('صيغة معرف عرض المادة غير صحيحة');
      const badClass = await rejection(asSchool(() => service.listSubmissionsBySubjectAndClass(String(teacher1), String(offering), 'x', req)));
      expect(badClass.message).toBe('صيغة معرف الفصل غير صحيحة');
      const notTaught = await rejection(asSchool(() =>
        service.listSubmissionsBySubjectAndClass(String(teacher1), String(offering), String(classA2), req)));
      expect(notTaught).toBeInstanceOf(ForbiddenException);
      expect(notTaught.message).toBe('لا تدرّس هذه المادة في هذا الفصل');

      const res: any = await asSchool(() =>
        service.listSubmissionsBySubjectAndClass(String(teacher1), String(offering), String(classA1), req));
      expect(res.data).toHaveLength(1);
      expect(res.data[0].projectId).toMatchObject({ title: 'مشروع', grade: 10 });
    });

    it('downloadSubmission: a zip for the teacher of the class', async () => {
      const project = await insertProject();
      const none = await rejection(asSchool(() => service.downloadSubmission(String(project._id), String(reem), owner, zipSink().res)));
      expect(none).toBeInstanceOf(NotFoundException);
      expect(none.message).toBe('لا توجد ملفات لهذا التقديم');

      await asSchool(() => service.submitFiles(String(project._id), student(reem), [upload('a.pdf')], req));
      const stranger = await rejection(asSchool(() => service.downloadSubmission(String(project._id), String(reem), teacher(id()), zipSink().res)));
      expect(stranger).toBeInstanceOf(ForbiddenException);
      expect(stranger.message).toBe('ليس لديك صلاحية لتنزيل هذا التقديم');

      const sink = zipSink();
      await asSchool(() => service.downloadSubmission(String(project._id), String(reem), teacher(teacher1), sink.res));
      expect(sink.headers['Content-Disposition']).toBe(`attachment; filename="submission_${reem}.zip"`);
      expect(sink.body().subarray(0, 2).toString()).toBe('PK');
    });

    it("gradeSubmission: by a teacher of the student's class, within the project's grade", async () => {
      const project = await insertProject();
      const noSubmission = await rejection(asSchool(() => service.gradeSubmission(String(project._id), String(reem), 5, teacher(teacher1))));
      expect(noSubmission).toBeInstanceOf(NotFoundException);
      expect(noSubmission.message).toBe('لا يوجد تقديم لهذا الطالب');

      await asSchool(() => service.submitFiles(String(project._id), student(reem), [upload('a.pdf')], req));
      const otherSection = await rejection(asSchool(() => service.gradeSubmission(String(project._id), String(reem), 5, teacher(teacher2))));
      expect(otherSection).toBeInstanceOf(ForbiddenException);
      expect(otherSection.message).toBe('ليس لديك صلاحية لتقييم هذا الطالب في هذه المادة');

      const tooHigh = await rejection(asSchool(() => service.gradeSubmission(String(project._id), String(reem), 11, teacher(teacher1))));
      expect(tooHigh).toBeInstanceOf(BadRequestException);
      expect(tooHigh.message).toBe('الدرجة يجب أن تكون بين 0 و 10');

      const res: any = await asSchool(() => service.gradeSubmission(String(project._id), String(reem), 9, teacher(teacher1)));
      expect(res).toMatchObject({
        message: 'تم تقييم التقديم بنجاح',
        data: { studentId: String(reem), projectId: String(project._id), achievedGrade: 9, maxGrade: 10 },
      });
      expect(res.data.gradedAt).toBeInstanceOf(Date);

      const otherSchool = await rejection(asSchool(() => service.gradeSubmission(String(projectB), String(reem), 5, teacher(teacher1))));
      expect(otherSchool).toBeInstanceOf(NotFoundException);
    });
  });
});
