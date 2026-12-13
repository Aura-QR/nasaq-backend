import { Test, TestingModule } from '@nestjs/testing';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { TimetableService } from './timetable.service';
import { Lecture, LectureSchema } from './schemas/lecture.schema';
import { Class, ClassSchema } from '../classes/schemas/class.schema';
import {
  SubjectOffering,
  SubjectOfferingSchema,
} from '../subject-offerings/schemas/subject-offering.schema';
import {
  TeacherAssignment,
  TeacherAssignmentSchema,
} from '../teacher-assignments/schemas/teacher-assignment.schema';
import { Term, TermSchema } from '../terms/schemas/term.schema';
import { Teacher, TeacherSchema } from '../teachers/schemas/teacher.schema';
import { Subject, SubjectSchema } from '../subjects/schemas/subject.schema';
import { School, SchoolSchema } from '../platform/schools/schemas/school.schema';
import { GradeLevel, GradeLevelSchema } from '../grade-levels/schemas/grade-level.schema';
import { Stage, StageSchema } from '../stages/schemas/stage.schema';
import {
  TeacherConstraint,
  TeacherConstraintSchema,
} from '../teacher-constraints/schemas/teacher-constraint.schema';
import { Substitution, SubstitutionSchema } from '../duty/schemas/substitution.schema';
import { tenantLocalStorage } from '../tenancy/tenant-storage';

const URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/nasaq-test';

describe('TimetableService', () => {
  let moduleRef: TestingModule;
  let service: TimetableService;
  let models: Record<string, any> = {};

  const schoolId = new Types.ObjectId();
  const academicYearId = new Types.ObjectId();
  const termId = new Types.ObjectId();

  let gradeFour: Types.ObjectId;
  let gradeFive: Types.ObjectId;
  let maths: any;
  let science: any;
  let arabic: any;
  let classes: Record<string, any> = {};
  let teachers: Record<string, any> = {};

  const asTenant = <T>(fn: () => Promise<T>): Promise<T> =>
    tenantLocalStorage.run({ schoolId: String(schoolId) } as any, fn);

  const mk = async (model: any, doc: any) =>
    (await model.collection.insertOne(doc)).insertedId;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(URI),
        MongooseModule.forFeature([
          { name: Lecture.name, schema: LectureSchema },
          { name: Class.name, schema: ClassSchema },
          { name: SubjectOffering.name, schema: SubjectOfferingSchema },
          { name: TeacherAssignment.name, schema: TeacherAssignmentSchema },
          { name: Term.name, schema: TermSchema },
          { name: Teacher.name, schema: TeacherSchema },
          { name: Subject.name, schema: SubjectSchema },
          { name: School.name, schema: SchoolSchema },
          // traceAssignments populates the grade level. The real app has every
          // model registered on the connection; an isolated test module does not.
          { name: GradeLevel.name, schema: GradeLevelSchema },
          // A stage may carry its own day (KG), so capacity reads it.
          { name: Stage.name, schema: StageSchema },
          { name: TeacherConstraint.name, schema: TeacherConstraintSchema },
          { name: Substitution.name, schema: SubstitutionSchema },
        ]),
      ],
      providers: [TimetableService],
    }).compile();

    service = moduleRef.get(TimetableService);
    for (const name of [
      Lecture.name, Class.name, SubjectOffering.name, TeacherAssignment.name,
      Term.name, Teacher.name, Subject.name, School.name, GradeLevel.name,
      TeacherConstraint.name,
      Substitution.name,
    ]) {
      models[name] = moduleRef.get(getModelToken(name));
    }
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  /** A five-day week of seven periods = 35 slots per class. */
  const setSchoolWeek = async (periodsPerDay = 7, workingDays = 5) => {
    const all = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    await models[School.name].collection.updateOne(
      { _id: schoolId },
      {
        $set: {
          'settings.periodsPerDay': periodsPerDay,
          'settings.workSchedule': all.map((day, i) => ({
            day,
            isWorkingDay: i < workingDays,
            startTime: null,
            endTime: null,
          })),
        },
      },
      { upsert: true },
    );
  };

  beforeEach(async () => {
    for (const model of Object.values(models)) {
      await model.collection.deleteMany({});
    }

    await mk(models[School.name], {
      _id: schoolId,
      name: 'مدرسة الاختبار',
      slug: `test-${Date.now()}`,
      settings: {},
    });
    await setSchoolWeek();

    await mk(models[Term.name], {
      _id: termId, academicYearId, name: 'الترم الأول', order: 1,
      startDate: new Date(), endDate: new Date(), status: 'active', schoolId,
    });

    gradeFour = new Types.ObjectId();
    gradeFive = new Types.ObjectId();

    const mkSubject = async (name: string) =>
      mk(models[Subject.name], { subjectName: name, isRequiredForPromotion: true, schoolId });

    const mkOffering = async (subjectId: any, gradeLevelId: any, periodsPerWeek: number) => {
      const _id = await mk(models[SubjectOffering.name], {
        subjectId, gradeLevelId, termId, periodsPerWeek, schoolId,
      });
      return { _id, subjectId, gradeLevelId, periodsPerWeek };
    };

    maths = await mkOffering(await mkSubject('رياضيات'), gradeFour, 6);
    science = await mkOffering(await mkSubject('علوم'), gradeFour, 4);
    arabic = await mkOffering(await mkSubject('لغتي'), gradeFive, 6);

    const mkClass = async (name: string, gradeLevelId: any) =>
      mk(models[Class.name], {
        name, gradeLevelId, academicYearId, gender: 'male',
        maxCapacity: 30, isActive: true, schoolId,
      });

    classes = {
      a: await mkClass('٤/١', gradeFour),
      b: await mkClass('٤/٢', gradeFour),
      c: await mkClass('٥/١', gradeFive),
    };

    const mkTeacher = async (name: string, specialization: string) =>
      mk(models[Teacher.name], { name, email: `${name}@x.com`, specialization, schoolId });

    teachers = {
      fatima: await mkTeacher('أ. فاطمة', 'رياضيات'),
      jihan: await mkTeacher('أ. جيهان', 'علوم'),
      marwa: await mkTeacher('أ. مروة', 'لغتي'),
    };
  });

  const assign = (teacherId: any, offering: any, classId: any = null) =>
    mk(models[TeacherAssignment.name], {
      teacherId, subjectOfferingId: offering._id, classId, schoolId,
    });

  const feasibility = () =>
    asTenant(() => service.getFeasibility(String(termId), schoolId));

  /** Add an unstaffed filler offering so grade 4 fills the 35-slot week without duplicate key error. */
  const fillGradeFour = async (periods = 25) => {
    const fillerSubjectId = await mk(models[Subject.name], {
      subjectName: `إضافي-${Date.now()}-${Math.random()}`,
      isRequiredForPromotion: false,
      schoolId,
    });
    return mk(models[SubjectOffering.name], {
      subjectId: fillerSubjectId,
      gradeLevelId: gradeFour,
      termId,
      periodsPerWeek: periods,
      schoolId,
    });
  };

  describe('capacity', () => {
    it('multiplies working days by periods per day', async () => {
      const capacity = await asTenant(() => service.getCapacity(schoolId));
      expect(capacity.workingDays).toHaveLength(5);
      expect(capacity.periodsPerDay).toBe(7);
      expect(capacity.slotsPerWeek).toBe(35);
    });

    it('counts only working days', async () => {
      await setSchoolWeek(7, 4);
      const capacity = await asTenant(() => service.getCapacity(schoolId));
      expect(capacity.slotsPerWeek).toBe(28);
    });

    it('falls back to a five-day week when nothing is configured', async () => {
      await models[School.name].collection.updateOne(
        { _id: schoolId },
        { $set: { 'settings.workSchedule': [] }, $unset: { 'settings.periodsPerDay': '' } },
      );
      const capacity = await asTenant(() => service.getCapacity(schoolId));
      expect(capacity.scheduleConfigured).toBe(false);
      expect(capacity.slotsPerWeek).toBe(35);
    });
  });

  describe('buildRequirements', () => {
    it('keeps the exact missing-term error', async () => {
      const missingTerm = String(new Types.ObjectId());
      await expect(
        asTenant(() => service.buildRequirements(missingTerm)),
      ).rejects.toMatchObject({
        status: 404,
        message: `Term ${missingTerm} not found`,
      });
    });

    it('expands a grade plan across every section of that grade', async () => {
      await assign(teachers.fatima, maths);

      const { requirements } = await asTenant(() =>
        service.buildRequirements(String(termId)),
      );

      // Maths is planned once for grade 4 but grade 4 has two classes.
      const mathRows = requirements.filter((r) => r.subjectName === 'رياضيات');
      expect(mathRows).toHaveLength(2);
      expect(mathRows.every((r) => r.teacherName === 'أ. فاطمة')).toBe(true);
      expect(mathRows.every((r) => r.periodsPerWeek === 6)).toBe(true);
    });

    it('does not leak a grade plan into another grade', async () => {
      const { requirements } = await asTenant(() =>
        service.buildRequirements(String(termId)),
      );
      const arabicRows = requirements.filter((r) => r.subjectName === 'لغتي');
      expect(arabicRows).toHaveLength(1);
      expect(arabicRows[0].className).toBe('٥/١');
    });

    /**
     * Reported from the field: one teacher covers the whole grade, another is
     * pinned to a single section. The pinned section resolved correctly, the
     * other came back with no teacher at all.
     */
    describe('a grade-wide assignment alongside a pinned one', () => {
      const mathsFor = (requirements: any[], className: string) =>
        requirements.find(
          (r) => r.className === className && r.subjectName === 'رياضيات',
        );

      it('covers the unpinned sections with the grade-wide teacher', async () => {
        await assign(teachers.fatima, maths);              // whole grade
        await assign(teachers.jihan, maths, classes.b);    // pinned to ٤/٢

        const { requirements } = await asTenant(() =>
          service.buildRequirements(String(termId)),
        );

        expect(mathsFor(requirements, '٤/٢').teacherName).toBe('أ. جيهان');
        expect(mathsFor(requirements, '٤/١').teacherName).toBe('أ. فاطمة');
        expect(mathsFor(requirements, '٤/١').teacherId).not.toBeNull();
      });

      it('does the same when the grade-wide row predates the classId field', async () => {
        // Rows written before classId existed have no such key at all, rather
        // than an explicit null.
        await mk(models[TeacherAssignment.name], {
          teacherId: teachers.fatima, subjectOfferingId: maths._id, schoolId,
        });
        await assign(teachers.jihan, maths, classes.b);

        const { requirements } = await asTenant(() =>
          service.buildRequirements(String(termId)),
        );

        expect(mathsFor(requirements, '٤/١').teacherName).toBe('أ. فاطمة');
        expect(mathsFor(requirements, '٤/٢').teacherName).toBe('أ. جيهان');
      });

      it('reaches the preview grid, not just the requirement list', async () => {
        await assign(teachers.fatima, maths);
        await assign(teachers.jihan, maths, classes.b);

        const result: any = await asTenant(() =>
          service.generate({ termId: String(termId) }, schoolId),
        );

        const teacherFor = (className: string) => {
          const cls = result.classes.find((c: any) => c.className === className);
          for (const day of cls.days) {
            for (const slot of day.slots) {
              if (slot.subjectName === 'رياضيات') return slot.teacherName;
            }
          }
          return null;
        };

        expect(teacherFor('٤/١')).toBe('أ. فاطمة');
        expect(teacherFor('٤/٢')).toBe('أ. جيهان');
      });

      it('leaves the section unstaffed when the grade-wide row is for another term', async () => {
        // The likeliest cause of the field report: an offering is subject ×
        // grade × TERM, so an assignment made in one term points at a
        // different offering id and cannot cover another term's classes.
        const otherTermId = new Types.ObjectId();
        const otherOffering = await mk(models[SubjectOffering.name], {
          subjectId: maths.subjectId, gradeLevelId: gradeFour,
          termId: otherTermId, periodsPerWeek: 6, schoolId,
        });

        await mk(models[TeacherAssignment.name], {
          teacherId: teachers.fatima, subjectOfferingId: otherOffering,
          classId: null, schoolId,
        });
        await assign(teachers.jihan, maths, classes.b);

        const { requirements } = await asTenant(() =>
          service.buildRequirements(String(termId)),
        );

        expect(mathsFor(requirements, '٤/٢').teacherName).toBe('أ. جيهان');
        expect(mathsFor(requirements, '٤/١').teacherId).toBeNull();
      });

      it('names the term the teacher is actually assigned in', async () => {
        // Otherwise this is indistinguishable from nobody being assigned at
        // all, which is what made the field report so hard to explain.
        const otherTermId = new Types.ObjectId();
        await mk(models[Term.name], {
          _id: otherTermId, academicYearId, name: 'الترم الثاني', order: 2,
          startDate: new Date(), endDate: new Date(), status: 'upcoming', schoolId,
        });
        const otherOffering = await mk(models[SubjectOffering.name], {
          subjectId: maths.subjectId, gradeLevelId: gradeFour,
          termId: otherTermId, periodsPerWeek: 6, schoolId,
        });
        await mk(models[TeacherAssignment.name], {
          teacherId: teachers.fatima, subjectOfferingId: otherOffering,
          classId: null, schoolId,
        });

        const report: any = await asTenant(() =>
          service.getFeasibility(String(termId), schoolId),
        );

        const problem = report.problems.find(
          (p: any) => p.type === 'assignment_wrong_term',
        );
        expect(problem).toBeDefined();
        expect(problem.blocking).toBe(false);
        expect(problem.terms).toContain('الترم الثاني');
        expect(problem.message).toContain('الترم الثاني');

        const stranded = report.unassignedSubjects.find(
          (u: any) => u.subjectName === 'رياضيات',
        );
        expect(stranded.assignedInOtherTerm).toBe('الترم الثاني');
      });

      it('says nothing when the subject is simply unassigned everywhere', async () => {
        const report: any = await asTenant(() =>
          service.getFeasibility(String(termId), schoolId),
        );

        expect(
          report.problems.some((p: any) => p.type === 'assignment_wrong_term'),
        ).toBe(false);
        expect(
          report.unassignedSubjects.every((u: any) => u.assignedInOtherTerm === null),
        ).toBe(true);
      });

      it('flags an assignment pinned to a class outside the subject\'s grade', async () => {
        // Produces exactly the reported symptom: one section resolves, the
        // other is null, and both assignments look right on screen. The pin
        // can never apply, so nothing covers the rest of the grade.
        await assign(teachers.fatima, maths, classes.c);   // ٥/١ — a grade-5 class
        await assign(teachers.jihan, maths, classes.b);    // ٤/٢

        const { requirements } = await asTenant(() =>
          service.buildRequirements(String(termId)),
        );
        expect(mathsFor(requirements, '٤/٢').teacherName).toBe('أ. جيهان');
        expect(mathsFor(requirements, '٤/١').teacherId).toBeNull();

        const report: any = await asTenant(() =>
          service.getFeasibility(String(termId), schoolId),
        );
        const problem = report.problems.find(
          (p: any) => p.type === 'assignment_pinned_elsewhere',
        );
        expect(problem).toBeDefined();
        expect(problem.count).toBe(1);
      });

      it('flags two teachers pinned to the same class', async () => {
        // The second silently overwrote the first, which reads as the first
        // teacher's assignment having disappeared.
        await assign(teachers.fatima, maths, classes.a);
        await assign(teachers.jihan, maths, classes.a);

        const report: any = await asTenant(() =>
          service.getFeasibility(String(termId), schoolId),
        );
        const problem = report.problems.find(
          (p: any) => p.type === 'assignment_pin_conflict',
        );
        expect(problem).toBeDefined();
        expect(problem.details[0].teacherIds).toHaveLength(2);
      });

      it('traces how each subject resolved, and every assignment in the school', async () => {
        await assign(teachers.fatima, maths, classes.c);   // stray pin
        await assign(teachers.jihan, maths, classes.b);

        const trace: any = await asTenant(() =>
          service.traceAssignments(String(termId), String(classes.a), schoolId),
        );

        expect(trace.class.name).toBe('٤/١');
        expect(trace.classesInThisGrade.map((c: any) => c.name).sort()).toEqual(['٤/١', '٤/٢']);

        const maths_ = trace.subjects.find((s: any) => s.subjectName === 'رياضيات');
        expect(maths_.resolvedTeacherId).toBeNull();
        expect(maths_.resolvedBy).toBe('nothing matched');
        expect(maths_.assignmentsOnThisOffering.gradeWide).toHaveLength(0);
        expect(maths_.assignmentsOnThisOffering.pinnedToAClass).toHaveLength(2);
        expect(
          maths_.assignmentsOnThisOffering.pinnedToAClass.every((p: any) => !p.isThisClass),
        ).toBe(true);

        // Every row in the school, so a wrong term or grade is visible.
        expect(trace.allAssignmentsInSchool).toHaveLength(2);
        expect(trace.allAssignmentsInSchool[0]).toHaveProperty('matchesThisTerm');
        expect(trace.allAssignmentsInSchool[0]).toHaveProperty('matchesThisGrade');
      });

      it('says plainly when a grade-wide assignment did the work', async () => {
        await assign(teachers.fatima, maths);

        const trace: any = await asTenant(() =>
          service.traceAssignments(String(termId), String(classes.a), schoolId),
        );

        const maths_ = trace.subjects.find((s: any) => s.subjectName === 'رياضيات');
        expect(maths_.resolvedBy).toBe('grade-wide assignment');
        expect(maths_.resolvedTeacherName).toBe('أ. فاطمة');
      });
    });

    it('prefers a teacher pinned to the class over the grade-wide one', async () => {
      await assign(teachers.fatima, maths);              // whole grade
      await assign(teachers.jihan, maths, classes.b);    // except 4/2

      const { requirements } = await asTenant(() =>
        service.buildRequirements(String(termId)),
      );

      const four2 = requirements.find(
        (r) => r.className === '٤/٢' && r.subjectName === 'رياضيات',
      );
      const four1 = requirements.find(
        (r) => r.className === '٤/١' && r.subjectName === 'رياضيات',
      );
      expect(four2.teacherName).toBe('أ. جيهان');
      expect(four1.teacherName).toBe('أ. فاطمة');
    });

    it('splits sections between teachers who share a grade, and does it the same way twice', async () => {
      await assign(teachers.fatima, maths);
      await assign(teachers.jihan, maths);

      const first = await asTenant(() => service.buildRequirements(String(termId)));
      const second = await asTenant(() => service.buildRequirements(String(termId)));

      const names = (result: any) =>
        result.requirements
          .filter((r: any) => r.subjectName === 'رياضيات')
          .map((r: any) => `${r.className}:${r.teacherName}`)
          .sort();

      expect(new Set(names(first)).size).toBe(2); // not both on one teacher
      // A generator that reshuffles teachers between runs is unusable.
      expect(names(first)).toEqual(names(second));
      expect(first.sharedOfferings).toHaveLength(1);
    });

    it('leaves the teacher null when nobody is assigned', async () => {
      const { requirements } = await asTenant(() =>
        service.buildRequirements(String(termId)),
      );
      expect(requirements.every((r) => r.teacherId === null)).toBe(true);
    });

    it('refuses a term with no active classes rather than reporting a happy empty plan', async () => {
      await models[Class.name].collection.deleteMany({});
      await expect(
        asTenant(() => service.buildRequirements(String(termId))),
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('feasibility', () => {
    it('blocks a plan that fits mathematically but leaves empty periods', async () => {
      await assign(teachers.fatima, maths);
      await assign(teachers.jihan, science);
      await assign(teachers.marwa, arabic);

      const report = await feasibility();

      expect(report.feasible).toBe(false);
      expect(report.slotsPerWeek).toBe(35);
      // (6 + 4) × two grade-4 classes + 6 × one grade-5 class
      expect(report.totalPeriodsNeeded).toBe(26);
      const problem = report.problems.find(
        (p) => p.type === 'class_underfilled' && p.className === '٤/١',
      );
      expect(problem).toMatchObject({
        blocking: true,
        required: 10,
        capacity: 35,
        missing: 25,
      });
    });

    it('passes only when every planned class exactly fills its week', async () => {
      // Scope this check to grade 4 and give it a ten-slot week: 6 maths + 4
      // science is now exactly complete for both sections.
      await setSchoolWeek(2, 5);
      await assign(teachers.fatima, maths, classes.a);
      await assign(teachers.jihan, maths, classes.b);
      await assign(teachers.jihan, science, classes.a);
      await assign(teachers.fatima, science, classes.b);

      const report = await asTenant(() =>
        service.getFeasibility(String(termId), schoolId, [
          String(classes.a),
          String(classes.b),
        ]),
      );

      expect(report.feasible).toBe(true);
      expect(report.slotsPerWeek).toBe(10);
      expect(report.classes.every((row) => row.ok)).toBe(true);
      expect(report.problems.filter((p) => p.blocking)).toHaveLength(0);
    });

    it('reports a class whose plan exceeds its week', async () => {
      await models[SubjectOffering.name].collection.updateOne(
        { _id: maths._id },
        { $set: { periodsPerWeek: 20 } },
      );
      await models[SubjectOffering.name].collection.updateOne(
        { _id: science._id },
        { $set: { periodsPerWeek: 20 } },
      );

      const report = await feasibility();

      expect(report.feasible).toBe(false);
      const problem = report.problems.find((p) => p.type === 'class_overbooked');
      expect(problem.required).toBe(40);
      expect(problem.capacity).toBe(35);
      expect(problem.message).toContain('40');
    });

    it('names the overloaded teacher and the two numbers', async () => {
      // One teacher taking maths and science across both grade-4 classes:
      // (6 + 4) × 2 = 20. Push maths up so the total clears 35.
      await models[SubjectOffering.name].collection.updateOne(
        { _id: maths._id },
        { $set: { periodsPerWeek: 15 } },
      );
      await assign(teachers.fatima, maths);
      await assign(teachers.fatima, science);

      const report = await feasibility();

      const problem = report.problems.find((p) => p.type === 'teacher_overloaded');
      expect(problem).toBeDefined();
      expect(problem.required).toBe(38); // (15 + 4) × 2
      expect(problem.capacity).toBe(35);
      expect(problem.teacherName).toBe('أ. فاطمة');
      expect(problem.message).toContain('أ. فاطمة');
      expect(report.feasible).toBe(false);
    });

    it('ranks teachers by load, heaviest first', async () => {
      await assign(teachers.fatima, maths);    // 6 × 2 = 12
      await assign(teachers.jihan, science);   // 4 × 2 = 8

      const report = await feasibility();

      expect(report.teachers[0].name).toBe('أ. فاطمة');
      expect(report.teachers[0].load).toBe(12);
      expect(report.teachers[1].load).toBe(8);
      expect(report.teachers[0].free).toBe(23);
    });

    it('flags unstaffed subjects without blocking — they schedule as gaps', async () => {
      await assign(teachers.fatima, maths);

      const report = await feasibility();

      const problem = report.problems.find((p) => p.type === 'subject_unassigned');
      expect(problem.blocking).toBe(false);
      // The missing-teacher warning itself is not blocking; this particular
      // fixture is blocked separately because its teaching plan is incomplete.
      expect(report.feasible).toBe(false);
      // science × 2 classes + arabic × 1
      expect(report.unassignedSubjects).toHaveLength(3);
    });

    it('warns when two teachers share a grade with nobody pinned', async () => {
      await assign(teachers.fatima, maths);
      await assign(teachers.jihan, maths);

      const report = await feasibility();

      const problem = report.problems.find((p) => p.type === 'assignment_shared');
      expect(problem.blocking).toBe(false);
      expect(problem.teacherCount).toBe(2);
    });

    it('blocks when nothing has been planned', async () => {
      await models[SubjectOffering.name].collection.updateMany(
        {},
        { $set: { periodsPerWeek: 0 } },
      );

      const report = await feasibility();

      expect(report.feasible).toBe(false);
      expect(report.problems.some((p) => p.type === 'nothing_planned')).toBe(true);
    });

    it('blocks when the week has no working days', async () => {
      await setSchoolWeek(7, 0);
      await assign(teachers.fatima, maths);

      const report = await feasibility();

      expect(report.feasible).toBe(false);
      expect(report.problems.some((p) => p.type === 'no_working_days')).toBe(true);
    });

    it('reports free slots per class', async () => {
      const report = await feasibility();
      const four1 = report.classes.find((c) => c.name === '٤/١');
      expect(four1.demand).toBe(10);   // maths 6 + science 4
      expect(four1.free).toBe(25);
      expect(four1.missing).toBe(25);
      expect(four1.ok).toBe(false);
    });

    it('ignores another school entirely', async () => {
      const otherSchool = new Types.ObjectId();
      await mk(models[Class.name], {
        name: 'غريب/١', gradeLevelId: gradeFour, academicYearId, gender: 'male',
        maxCapacity: 30, isActive: true, schoolId: otherSchool,
      });

      const report = await feasibility();

      expect(report.classes.map((c) => c.name)).not.toContain('غريب/١');
      expect(report.classes).toHaveLength(3);
    });
  });

  describe('generate', () => {
    /**
     * Shrink the week so that each grade's plan *exactly* fills it.
     * Grade 4: maths(6) + science(4) = 10 → 2 periods × 5 days.
     * Grade 5: arabic needs bumping from 6 to 10.
     * Call this before any commit test that touches all three classes.
     */
    const fillWeekForCommit = async () => {
      await setSchoolWeek(2, 5); // 10 slots
      await models[SubjectOffering.name].collection.updateOne(
        { _id: arabic._id }, { $set: { periodsPerWeek: 10 } },
      );
    };

    /**
     * Shrink the week so grade 4's plan exactly fills it.
     * Grade 4: maths(6) + science(4) = 10 → 2 periods × 5 days.
     * Call this before any commit test that only touches grade-4 classes.
     */
    const fillWeekForGradeFour = () => setSchoolWeek(2, 5);

    /** A staffed school: after fillWeekForCommit → 10 + 10 + 10 = 30 periods. */
    const staffEverything = async () => {
      await assign(teachers.fatima, maths);
      await assign(teachers.jihan, science);
      await assign(teachers.marwa, arabic);
    };

    /** A staffed school with balanced teacher loads for a 10-slot week: 10 + 10 + 10 = 30 periods. */
    const staffEverythingEvenly = async () => {
      await assign(teachers.fatima, maths, classes.a);
      await assign(teachers.jihan, maths, classes.b);
      await assign(teachers.jihan, science, classes.a);
      await assign(teachers.fatima, science, classes.b);
      await assign(teachers.marwa, arabic);
    };

    const generate = (overrides: any = {}) =>
      asTenant(() =>
        service.generate({ termId: String(termId), ...overrides }, schoolId),
      );

    it('keeps the complete preview response and deterministic grid for an unstaffed class', async () => {
      await setSchoolWeek(3, 2);
      const result = await generate({ classIds: [String(classes.c)] });
      expect(result).toEqual({
        mode: 'preview',
        termId: String(termId),
        workingDays: ['sunday', 'monday'],
        periodsPerDay: 3,
        periodsByDay: { sunday: 3, monday: 3 },
        maxPeriodsPerDay: 3,
        slotsPerWeek: 6,
        uniformWeek: true,
        scheduleConfigured: true,
        placed: 6,
        unplaced: 0,
        skippedClasses: 0,
        classes: [
          {
            classId: String(classes.c),
            className: '٥/١',
            periods: 6,
            days: ['sunday', 'monday'].map((dayOfWeek) => ({
              dayOfWeek,
              slots: [1, 2, 3].map((slot) => ({
                slot,
                subjectOfferingId: String(arabic._id),
                subjectName: 'لغتي',
                teacherId: null,
                teacherName: null,
              })),
            })),
          },
        ],
        classPlans: [
          {
            classId: String(classes.c),
            name: '٥/١',
            gradeLevelId: String(gradeFive),
            demand: 6,
            capacity: 6,
            free: 0,
            missing: 0,
            excess: 0,
            ok: true,
          },
        ],
        problems: [],
        written: false,
      });
      expect(await models[Lecture.name].collection.countDocuments({})).toBe(0);
    });

    it.each([
      {
        error: Object.assign(new Error('duplicate key'), { code: 11000 }),
        reason: 'conflict',
      },
      {
        error: new Error('characterized write failure'),
        reason: 'characterized write failure',
      },
    ])(
      'reports a failed insert as $reason and continues writing later lectures',
      async ({ error, reason }) => {
        await fillWeekForCommit();
        await staffEverythingEvenly();
        const create = jest
          .spyOn(models[Lecture.name], 'create')
          .mockRejectedValueOnce(error);
        try {
          const result = await generate({ mode: 'commit' });
          expect(result).toMatchObject({
            mode: 'commit',
            placed: 30,
            written: 29,
            failed: 1,
            deleted: 0,
          });
          expect(result.problems).toContainEqual({
            type: 'no_slot_left',
            message:
              '1 lectures were rejected by the database as conflicts. This means something else was written for the same slot between the preview and the commit.',
            blocking: false,
            failures: [
              {
                className: expect.any(String),
                subjectName: expect.any(String),
                dayOfWeek: expect.any(String),
                slot: expect.any(Number),
                reason,
              },
            ],
          });
          expect(await models[Lecture.name].collection.countDocuments({})).toBe(
            29,
          );
        } finally {
          create.mockRestore();
        }
      },
    );

    it('places every planned period', async () => {
      await staffEverything();

      const result: any = await generate();

      // (6 maths + 4 science) × two grade-4 classes + 6 arabic × one grade-5
      expect(result.placed).toBe(26);
      expect(result.unplaced).toBe(0);
      // class_underfilled is expected here (the plan leaves empty slots); what
      // matters is that nothing else — like no_slot_left — blocked placement.
      expect(
        result.problems.filter((p: any) => p.blocking && p.type !== 'class_underfilled'),
      ).toHaveLength(0);
    });

    it('writes nothing in preview mode', async () => {
      await staffEverything();

      const result: any = await generate();

      expect(result.mode).toBe('preview');
      expect(result.written).toBe(false);
      expect(await models[Lecture.name].collection.countDocuments({})).toBe(0);
    });

    it('never books a class into two lessons at once', async () => {
      await staffEverything();

      const result: any = await generate();

      const seen = new Set<string>();
      for (const cls of result.classes) {
        for (const day of cls.days) {
          for (const slot of day.slots) {
            if (!slot.subjectOfferingId) continue;
            const cell = `${cls.classId}|${day.dayOfWeek}|${slot.slot}`;
            expect(seen.has(cell)).toBe(false);
            seen.add(cell);
          }
        }
      }
    });

    it('never books a teacher into two classes at once', async () => {
      await staffEverything();

      const result: any = await generate();

      const seen = new Set<string>();
      for (const cls of result.classes) {
        for (const day of cls.days) {
          for (const slot of day.slots) {
            if (!slot.teacherId) continue;
            const cell = `${slot.teacherId}|${day.dayOfWeek}|${slot.slot}`;
            expect(seen.has(cell)).toBe(false);
            seen.add(cell);
          }
        }
      }
    });

    it('gives each class exactly the periods its plan asks for', async () => {
      await staffEverything();

      const result: any = await generate();

      const four1 = result.classes.find((c: any) => c.className === '٤/١');
      expect(four1.periods).toBe(10);

      const counts = new Map<string, number>();
      for (const day of four1.days) {
        for (const slot of day.slots) {
          if (!slot.subjectName) continue;
          counts.set(slot.subjectName, (counts.get(slot.subjectName) ?? 0) + 1);
        }
      }
      expect(counts.get('رياضيات')).toBe(6);
      expect(counts.get('علوم')).toBe(4);
    });

    it('spreads a subject as evenly as the week allows', async () => {
      await staffEverything();

      const result: any = await generate();

      const four1 = result.classes.find((c: any) => c.className === '٤/١');
      const perDay = four1.days.map(
        (day: any) => day.slots.filter((s: any) => s.subjectName === 'رياضيات').length,
      );

      // Six maths periods over five working days cannot fit one a day — by
      // pigeonhole some day takes two. The point is that it is two and not
      // six: an evenly spread week, not a Sunday of nothing but maths.
      expect(Math.max(...perDay)).toBe(2);
      expect(perDay.filter((n: number) => n > 0)).toHaveLength(5);
      expect(perDay.reduce((a: number, b: number) => a + b, 0)).toBe(6);
    });

    it('honours maxSamePerDay when asked for doubles', async () => {
      await staffEverything();

      const result: any = await generate({ maxSamePerDay: 2 });

      const four1 = result.classes.find((c: any) => c.className === '٤/١');
      for (const day of four1.days) {
        const maths = day.slots.filter((s: any) => s.subjectName === 'رياضيات');
        expect(maths.length).toBeLessThanOrEqual(2);
      }
    });

    it('schedules unstaffed subjects as visible gaps', async () => {
      await assign(teachers.fatima, maths); // science and arabic have nobody

      const result: any = await generate();

      expect(result.placed).toBe(26);
      const unstaffed: any[] = [];
      for (const cls of result.classes) {
        for (const day of cls.days) {
          for (const slot of day.slots) {
            if (slot.subjectOfferingId && !slot.teacherId) unstaffed.push(slot);
          }
        }
      }
      expect(unstaffed.length).toBe(14); // science 4×2 + arabic 6
    });

    it('can be told to leave unstaffed subjects out entirely', async () => {
      await assign(teachers.fatima, maths);

      const result: any = await generate({ includeUnstaffed: false });

      expect(result.placed).toBe(12); // maths only, both grade-4 classes
    });

    it('does not commit holes created by excluding unstaffed subjects', async () => {
      await fillWeekForGradeFour();
      await assign(teachers.fatima, maths); // science is planned but unstaffed

      const result: any = await generate({
        mode: 'commit',
        includeUnstaffed: false,
        classIds: [String(classes.a)],
      });

      expect(result.written).toBe(0);
      expect(result.problems).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'unstaffed_excluded',
            blocking: true,
            className: '٤/١',
            omitted: 4,
          }),
        ]),
      );
      expect(await models[Lecture.name].collection.countDocuments({})).toBe(0);
    });

    it('is deterministic — two previews match', async () => {
      await staffEverything();

      const first: any = await generate();
      const second: any = await generate();

      expect(JSON.stringify(first.classes)).toBe(JSON.stringify(second.classes));
    });

    it('does not commit a timetable whose subject plan leaves empty periods', async () => {
      await staffEverything();

      const result: any = await generate({ mode: 'commit' });

      expect(result.written).toBe(0);
      expect(result.classes).toEqual([]);
      expect(result.problems).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'class_underfilled',
            blocking: true,
            className: '٤/١',
            required: 10,
            capacity: 35,
            missing: 25,
          }),
        ]),
      );
      expect(await models[Lecture.name].collection.countDocuments({})).toBe(0);
    });

    it('does not partially commit when teacher constraints leave planned periods unplaced', async () => {
      await fillWeekForGradeFour();
      await assign(teachers.fatima, maths);
      await assign(teachers.jihan, science);
      await mk(models[TeacherConstraint.name], {
        teacherId: teachers.fatima,
        termId,
        unavailable: [
          { day: 'sunday', slots: [] },
          { day: 'monday', slots: [] },
          { day: 'tuesday', slots: [] },
          { day: 'wednesday', slots: [] },
          { day: 'thursday', slots: [] },
        ],
        schoolId,
      });

      const result: any = await generate({
        mode: 'commit',
        classIds: [String(classes.a)],
      });

      expect(result.placed).toBeGreaterThan(0);
      expect(result.unplaced).toBeGreaterThan(0);
      expect(result.written).toBe(0);
      expect(result.problems).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'no_slot_left', blocking: true }),
        ]),
      );
      expect(await models[Lecture.name].collection.countDocuments({})).toBe(0);
    });

    it('commits real lectures', async () => {
      await fillWeekForCommit();
      await staffEverythingEvenly();

      const result: any = await generate({ mode: 'commit' });

      expect(result.mode).toBe('commit');
      expect(result.written).toBe(30);
      expect(result.failed).toBe(0);
      expect(await models[Lecture.name].collection.countDocuments({})).toBe(30);

      const one = await models[Lecture.name].collection.findOne({});
      expect(one.termId).toBeDefined();
      expect(one.preparation).toEqual([]);
    });

    it('leaves a hand-built timetable alone by default', async () => {
      await fillWeekForCommit();
      await staffEverythingEvenly();
      await models[Lecture.name].collection.insertOne({
        classId: classes.a, subjectOfferingId: maths._id, termId,
        teacherId: teachers.fatima, dayOfWeek: 'sunday', slot: 1,
        preparation: [], schoolId,
      });

      const result: any = await generate({ mode: 'commit' });

      // 4/1 is skipped whole; 4/2 and 5/1 are still built.
      expect(result.skippedClasses).toBe(1);
      expect(result.classes.map((c: any) => c.className)).not.toContain('٤/١');
      const fourOne = await models[Lecture.name].collection.countDocuments({
        classId: classes.a,
      });
      expect(fourOne).toBe(1); // untouched
    });

    it('rebuilds when told to replace', async () => {
      await fillWeekForCommit();
      await staffEverythingEvenly();
      await models[Lecture.name].collection.insertOne({
        classId: classes.a, subjectOfferingId: maths._id, termId,
        teacherId: teachers.fatima, dayOfWeek: 'sunday', slot: 1,
        preparation: [], schoolId,
      });

      const result: any = await generate({ mode: 'commit', onExisting: 'replace' });

      expect(result.deleted).toBe(1);
      expect(result.written).toBe(30);
      expect(await models[Lecture.name].collection.countDocuments({})).toBe(30);
    });

    it('refuses to replace a lecture with a future cover before deleting the timetable', async () => {
      await fillWeekForCommit();
      await staffEverythingEvenly();
      const lectureId = await models[Lecture.name].collection.insertOne({
        classId: classes.a, subjectOfferingId: maths._id, termId,
        teacherId: teachers.fatima, dayOfWeek: 'sunday', slot: 1,
        preparation: [], schoolId,
      }).then((r: any) => r.insertedId);
      await models[Substitution.name].collection.insertOne({
        schoolId, date: new Date('2027-03-21T00:00:00.000Z'), lectureId,
        substituteTeacherId: new Types.ObjectId(), substituteTeacherName: 'سارة',
        substituteType: 'Teacher', slot: 1,
      });

      await expect(generate({ mode: 'commit', onExisting: 'replace' }))
        .rejects.toMatchObject({ status: 400, message: expect.stringContaining('2027-03-21') });

      expect(await models[Lecture.name].collection.findOne({ _id: lectureId })).not.toBeNull();
      expect(await models[Lecture.name].collection.countDocuments({ classId: classes.a })).toBe(1);
    });

    it('reports what it could not place instead of failing the whole run', async () => {
      // One teacher for everything: (6 + 4) × 2 + 6 = 26 periods for one
      // person, which fits, so push maths up until it cannot.
      await models[SubjectOffering.name].collection.updateOne(
        { _id: maths._id }, { $set: { periodsPerWeek: 18 } },
      );
      await assign(teachers.fatima, maths);
      await assign(teachers.fatima, science);
      await assign(teachers.fatima, arabic);

      const result: any = await generate();

      // 18×2 + 4×2 + 6 = 50 periods for a 35-slot week.
      expect(result.unplaced).toBeGreaterThan(0);
      expect(result.placed).toBeGreaterThan(0); // the rest still got built
      const problem = result.problems.find((p: any) => p.type === 'no_slot_left');
      expect(problem.blocking).toBe(false);
      expect(problem.className).toBeDefined();
      expect(problem.subjectName).toBeDefined();
    });

    it('handles a realistic school — 6 grades, 12 classes, 8 subjects', async () => {
      // 6 grades × 8 subjects = 48 offerings, 30 periods a week each, across
      // 12 classes = 360 periods. A real school, not a toy.
      const plan = [
        ['لغتي', 6], ['رياضيات', 6], ['دراسات إسلامية', 5], ['علوم', 4],
        ['إنجليزي', 4], ['تربية بدنية', 2], ['مهارات رقمية', 2], ['تربية فنية', 1],
      ] as [string, number][];

      const grades = Array.from({ length: 6 }, () => new Types.ObjectId());

      // One teacher per subject per two grades, so nobody is over 35 periods:
      // 30 periods a grade / 8 subjects, two classes each.
      for (const [subjectName, periods] of plan) {
        const subjectId = await mk(models[Subject.name], {
          subjectName, isRequiredForPromotion: true, schoolId,
        });

        for (let g = 0; g < grades.length; g++) {
          const offeringId = await mk(models[SubjectOffering.name], {
            subjectId, gradeLevelId: grades[g], termId,
            periodsPerWeek: periods, schoolId,
          });

          const teacherId = await mk(models[Teacher.name], {
            name: `${subjectName}-${g}`, email: `${subjectName}${g}@x.com`,
            specialization: subjectName, schoolId,
          });

          await mk(models[TeacherAssignment.name], {
            teacherId, subjectOfferingId: offeringId, classId: null, schoolId,
          });
        }
      }

      for (let g = 0; g < grades.length; g++) {
        for (const section of [1, 2]) {
          await mk(models[Class.name], {
            name: `${g + 1}/${section}`, gradeLevelId: grades[g], academicYearId,
            gender: 'male', maxCapacity: 30, isActive: true, schoolId,
          });
        }
      }

      const started = Date.now();
      const result: any = await generate();
      const elapsed = Date.now() - started;

      // 12 new classes × 30 periods, plus the 26 from the base fixture.
      expect(result.placed).toBe(386);
      expect(result.unplaced).toBe(0);
      expect(elapsed).toBeLessThan(10_000);

      // And nothing conflicts.
      const classCells = new Set<string>();
      const teacherCells = new Set<string>();
      for (const cls of result.classes) {
        for (const day of cls.days) {
          for (const slot of day.slots) {
            if (!slot.subjectOfferingId) continue;
            const c = `${cls.classId}|${day.dayOfWeek}|${slot.slot}`;
            expect(classCells.has(c)).toBe(false);
            classCells.add(c);
            if (slot.teacherId) {
              const t = `${slot.teacherId}|${day.dayOfWeek}|${slot.slot}`;
              expect(teacherCells.has(t)).toBe(false);
              teacherCells.add(t);
            }
          }
        }
      }
    }, 30_000);

    it('refuses a week with no working days', async () => {
      await setSchoolWeek(7, 0);
      await staffEverything();

      await expect(generate()).rejects.toMatchObject({ status: 400 });
    });

    it('says so when there is nothing planned', async () => {
      await models[SubjectOffering.name].collection.updateMany(
        {}, { $set: { periodsPerWeek: 0 } },
      );

      const result: any = await generate();

      expect(result.placed).toBe(0);
      expect(result.problems[0].type).toBe('nothing_planned');
      expect(result.problems[0].blocking).toBe(true);
    });

    it('splits a shared grade between both teachers', async () => {
      await assign(teachers.fatima, maths);
      await assign(teachers.jihan, maths);

      const result: any = await generate();

      const mathTeachers = new Set<string>();
      for (const cls of result.classes) {
        for (const day of cls.days) {
          for (const slot of day.slots) {
            if (slot.subjectName === 'رياضيات' && slot.teacherId) {
              mathTeachers.add(slot.teacherId);
            }
          }
        }
      }
      expect(mathTeachers.size).toBe(2);
    });

    it('only touches the classes it was asked for', async () => {
      await setSchoolWeek(3, 2); // 6 slots = arabic 6
      await staffEverything();

      const result: any = await generate({
        mode: 'commit',
        classIds: [String(classes.c)],
      });

      expect(result.classes).toHaveLength(1);
      expect(result.classes[0].className).toBe('٥/١');
      expect(await models[Lecture.name].collection.countDocuments({})).toBe(6);
    });

    it('produces a timetable the database accepts', async () => {
      // The unique indexes are the real guarantee. If the search were wrong,
      // the commit would report failures rather than silently double-booking.
      await models[Lecture.name].createIndexes();
      await fillWeekForCommit();
      await staffEverythingEvenly();

      const result: any = await generate({ mode: 'commit' });

      expect(result.failed).toBe(0);
      expect(result.written).toBe(result.placed);
    });
  });

  describe('a week whose days are not all the same length', () => {
    /** Sun/Mon/Tue 8, Wed/Thu 7, and a short Friday of 6. */
    const setUnevenWeek = async (byDay: Record<string, number | null>) => {
      const all = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
      await models[School.name].collection.updateOne(
        { _id: schoolId },
        {
          $set: {
            'settings.periodsPerDay': 8,
            'settings.workSchedule': all.map((day) => ({
              day,
              isWorkingDay: day in byDay,
              startTime: null,
              endTime: null,
              periodsPerDay: byDay[day] ?? null,
            })),
          },
        },
      );
    };

    const capacity = () => asTenant(() => service.getCapacity(schoolId));

    it('adds the days up instead of multiplying one number', async () => {
      await setUnevenWeek({ sunday: 8, monday: 8, tuesday: 8, wednesday: 7, thursday: 7 });

      const cap: any = await capacity();

      // 8+8+8+7+7 — not 5 x 8.
      expect(cap.slotsPerWeek).toBe(38);
      expect(cap.uniformWeek).toBe(false);
      expect(cap.periodsByDay.thursday).toBe(7);
    });

    it('falls back to the school number for a day that names none', async () => {
      await setUnevenWeek({ sunday: null, monday: null, tuesday: null, wednesday: 6, thursday: 6 });

      const cap: any = await capacity();

      expect(cap.periodsByDay.sunday).toBe(8);
      expect(cap.slotsPerWeek).toBe(8 + 8 + 8 + 6 + 6);
    });

    it('still reports a uniform week as uniform', async () => {
      await setUnevenWeek({ sunday: 7, monday: 7, tuesday: 7, wednesday: 7, thursday: 7 });

      const cap: any = await capacity();

      expect(cap.uniformWeek).toBe(true);
      expect(cap.slotsPerWeek).toBe(35);
    });

    it('never schedules a lesson into a period the short day does not have', async () => {
      await setUnevenWeek({ sunday: 8, monday: 8, tuesday: 8, wednesday: 7, thursday: 3 });
      // Enough work to be forced to use every day. Total must equal capacity (34).
      await models[SubjectOffering.name].collection.updateOne(
        { _id: maths._id }, { $set: { periodsPerWeek: 20 } },
      );
      await models[SubjectOffering.name].collection.updateOne(
        { _id: science._id }, { $set: { periodsPerWeek: 14 } },
      );
      await assign(teachers.fatima, maths);
      await assign(teachers.jihan, science);

      await asTenant(() =>
        service.generate(
          { termId: String(termId), classIds: [String(classes.a)], mode: 'commit' } as any,
          schoolId,
        ),
      );

      const rows = await models[Lecture.name].collection
        .find({ classId: classes.a }).toArray();

      expect(rows.length).toBeGreaterThan(15);
      const overflow = rows.filter(
        (l: any) =>
          (l.dayOfWeek === 'thursday' && l.slot > 3) ||
          (l.dayOfWeek === 'wednesday' && l.slot > 7) ||
          l.slot > 8,
      );
      expect(overflow).toEqual([]);
    });

    it('renders each day at its own length rather than padding', async () => {
      await setUnevenWeek({ sunday: 8, monday: 8, tuesday: 8, wednesday: 7, thursday: 3 });
      await assign(teachers.fatima, maths);

      const result: any = await asTenant(() =>
        service.generate(
          { termId: String(termId), classIds: [String(classes.a)], mode: 'preview' } as any,
          schoolId,
        ),
      );

      const days = result.classes[0].days;
      expect(days.find((d: any) => d.dayOfWeek === 'sunday').slots).toHaveLength(8);
      expect(days.find((d: any) => d.dayOfWeek === 'thursday').slots).toHaveLength(3);
    });

    it('measures a class against the summed week, not the longest day', async () => {
      await setUnevenWeek({ sunday: 8, monday: 8, tuesday: 8, wednesday: 7, thursday: 3 });
      // 34 slots exist; ask for 40.
      await models[SubjectOffering.name].collection.updateOne(
        { _id: maths._id }, { $set: { periodsPerWeek: 40 } },
      );
      await assign(teachers.fatima, maths);

      const report: any = await feasibility();

      expect(report.slotsPerWeek).toBe(34);
      const problem = report.problems.find((p: any) => p.type === 'class_overbooked');
      expect(problem).toBeDefined();
    });
  });

  describe('teachers already booked in a class we are not rebuilding', () => {
    it('does not plan on top of them', async () => {
      // ٥/١ keeps a hand-built timetable; فاطمة teaches there all Sunday.
      await fillGradeFour();
      await assign(teachers.fatima, maths);
      await assign(teachers.fatima, arabic, classes.c);
      for (let slot = 1; slot <= 6; slot++) {
        await mk(models[Lecture.name], {
          classId: classes.c, teacherId: teachers.fatima,
          subjectOfferingId: arabic._id, termId, dayOfWeek: 'sunday', slot, schoolId,
        });
      }

      // Rebuild ٤/١ only. onExisting defaults to skip, so ٥/١ is left alone.
      const result: any = await asTenant(() =>
        service.generate(
          { termId: String(termId), classIds: [String(classes.a)], mode: 'commit' } as any,
          schoolId,
        ),
      );

      // Every write must land: planning against a teacher who is not actually
      // free is what the database used to have to catch.
      expect(result.failed).toBe(0);
      expect(result.written).toBe(result.placed);

      // She may still teach ٤/١ on Sunday — just not in the six periods she is
      // already standing in ٥/١ for.
      const clash = await models[Lecture.name].collection
        .find({
          teacherId: teachers.fatima, dayOfWeek: 'sunday',
          classId: classes.a, slot: { $lte: 6 },
        })
        .toArray();
      expect(clash).toEqual([]);
    });

    it('still uses those slots when the class is being replaced', async () => {
      await fillGradeFour();
      await assign(teachers.fatima, maths);
      for (let slot = 1; slot <= 6; slot++) {
        await mk(models[Lecture.name], {
          classId: classes.a, teacherId: teachers.fatima,
          subjectOfferingId: maths._id, termId, dayOfWeek: 'sunday', slot, schoolId,
        });
      }

      const result: any = await asTenant(() =>
        service.generate(
          {
            termId: String(termId), classIds: [String(classes.a)],
            mode: 'commit', onExisting: 'replace',
          } as any,
          schoolId,
        ),
      );

      // The old ones go first, so their slots are genuinely free again.
      expect(result.deleted).toBe(6);
      expect(result.failed).toBe(0);
      expect(result.written).toBeGreaterThan(0);
    });
  });

  describe('teacher constraints', () => {
    const block = (teacherId: any, unavailable: any[]) =>
      mk(models[TeacherConstraint.name], { teacherId, termId, unavailable, schoolId });

    const commitFor = (classId: any) =>
      asTenant(() =>
        service.generate(
          { termId: String(termId), classIds: [String(classId)], mode: 'commit' } as any,
          schoolId,
        ),
      );

    const cellsOf = async (teacherId: any) =>
      (await models[Lecture.name].collection.find({ teacherId }).toArray())
        .map((l: any) => `${l.dayOfWeek}|${l.slot}`);

    it('never puts a teacher on a day they are unavailable', async () => {
      await fillGradeFour();
      await assign(teachers.fatima, maths);
      await block(teachers.fatima, [{ day: 'wednesday', slots: [] }]);

      await commitFor(classes.a);

      const rows = await models[Lecture.name].collection
        .find({ teacherId: teachers.fatima }).toArray();
      expect(rows).toHaveLength(6);
      expect(rows.map((l: any) => l.dayOfWeek)).not.toContain('wednesday');
    });

    it('honours a block on named periods rather than the whole day', async () => {
      await fillGradeFour();
      await assign(teachers.fatima, maths);
      // "not the last two periods", any day.
      await block(teachers.fatima, [
        { day: 'sunday', slots: [6, 7] },
        { day: 'monday', slots: [6, 7] },
        { day: 'tuesday', slots: [6, 7] },
        { day: 'wednesday', slots: [6, 7] },
        { day: 'thursday', slots: [6, 7] },
      ]);

      await commitFor(classes.a);

      const slots = (await models[Lecture.name].collection
        .find({ teacherId: teachers.fatima })
        .toArray()).map((l: any) => l.slot);
      expect(slots.length).toBe(6);
      expect(Math.max(...slots)).toBeLessThanOrEqual(5);
    });

    it('leaves the rest of that day usable', async () => {
      await fillGradeFour();
      await assign(teachers.fatima, maths);
      await block(teachers.fatima, [{ day: 'sunday', slots: [1] }]);

      await commitFor(classes.a);

      const cells = await cellsOf(teachers.fatima);
      expect(cells).not.toContain('sunday|1');
      expect(cells.length).toBe(6);
    });

    it('does not constrain a teacher who has no row', async () => {
      await fillGradeFour();
      await assign(teachers.fatima, maths);
      await block(teachers.jihan, [{ day: 'wednesday', slots: [] }]);

      await commitFor(classes.a);

      // Jihan's block says nothing about Fatima.
      expect(await cellsOf(teachers.fatima)).toHaveLength(6);
    });

    it('is scoped to its own term', async () => {
      const otherTerm = new Types.ObjectId();
      await fillGradeFour();
      await assign(teachers.fatima, maths);
      await mk(models[TeacherConstraint.name], {
        teacherId: teachers.fatima, termId: otherTerm,
        unavailable: [{ day: 'sunday', slots: [] }, { day: 'monday', slots: [] }],
        schoolId,
      });

      await commitFor(classes.a);

      // A constraint written for another term must not shrink this one.
      const days = (await models[Lecture.name].collection
        .find({ teacherId: teachers.fatima })
        .toArray()).map((l: any) => l.dayOfWeek);
      expect(days).toContain('sunday');
    });

    it('reports what it could not place rather than pretending', async () => {
      await fillGradeFour();
      await assign(teachers.fatima, maths);
      // Six periods, and only Sunday left to hold them.
      await block(teachers.fatima, [
        { day: 'monday', slots: [] },
        { day: 'tuesday', slots: [] },
        { day: 'wednesday', slots: [] },
        { day: 'thursday', slots: [] },
      ]);

      await commitFor(classes.a);

      // A seven-period Sunday can hold six, so this still fits — the point is
      // that everything landed on the one day left open.
      const days = new Set(
        (await models[Lecture.name].collection
          .find({ teacherId: teachers.fatima })
          .toArray()).map((l: any) => l.dayOfWeek),
      );
      expect([...days]).toEqual(['sunday']);
    });
  });

  describe('feasibility sees the constraints too', () => {
    const block = (teacherId: any, unavailable: any[]) =>
      mk(models[TeacherConstraint.name], { teacherId, termId, unavailable, schoolId });

    it('measures a teacher against their available time, not the whole week', async () => {
      // Six periods for each of two classes, and only Sunday left open.
      await assign(teachers.fatima, maths);
      await block(teachers.fatima, [
        { day: 'monday', slots: [] },
        { day: 'tuesday', slots: [] },
        { day: 'wednesday', slots: [] },
        { day: 'thursday', slots: [] },
      ]);

      const report: any = await feasibility();
      const row = report.teachers.find((t: any) => t.teacherId === String(teachers.fatima));

      // Twelve periods across two classes, seven slots left.
      expect(row.load).toBe(12);
      expect(row.capacity).toBe(7);
      expect(row.ok).toBe(false);

      const problem = report.problems.find((p: any) => p.type === 'teacher_overloaded');
      expect(problem.constrained).toBe(true);
      expect(problem.message).toContain('only available for 7');
    });

    it('still reports the full week for an unconstrained teacher', async () => {
      await assign(teachers.fatima, maths);

      const report: any = await feasibility();
      const row = report.teachers.find((t: any) => t.teacherId === String(teachers.fatima));

      expect(row.capacity).toBe(35);
      expect(row.ok).toBe(true);
    });

    it('counts named slots, not only whole days', async () => {
      await assign(teachers.fatima, maths);
      await block(teachers.fatima, [
        { day: 'sunday', slots: [6, 7] },
        { day: 'monday', slots: [6, 7] },
      ]);

      const report: any = await feasibility();
      const row = report.teachers.find((t: any) => t.teacherId === String(teachers.fatima));

      expect(row.capacity).toBe(31);
    });
  });

  describe('subject slot preference', () => {
    const commitFor = (classId: any) =>
      asTenant(() =>
        service.generate(
          { termId: String(termId), classIds: [String(classId)], mode: 'commit' } as any,
          schoolId,
        ),
      );

    const slotsOfSubject = async (offering: any) =>
      (await models[Lecture.name].collection
        .find({ subjectOfferingId: offering._id })
        .toArray()).map((l: any) => l.slot);

    it('pulls an early subject ahead of a late one', async () => {
      await fillGradeFour();
      await models[SubjectOffering.name].collection.updateOne(
        { _id: maths._id }, { $set: { slotPreference: 'early' } },
      );
      await models[SubjectOffering.name].collection.updateOne(
        { _id: science._id }, { $set: { slotPreference: 'late' } },
      );
      await assign(teachers.fatima, maths);
      await assign(teachers.jihan, science);

      await commitFor(classes.a);

      const early = await slotsOfSubject(maths);
      const late = await slotsOfSubject(science);
      const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

      expect(avg(early)).toBeLessThan(avg(late));
    });

    it('changes nothing for a plan that never set a preference', async () => {
      await fillGradeFour();
      await assign(teachers.fatima, maths);

      const result: any = await commitFor(classes.a);

      // Six maths periods, and four of science which has no teacher.
      expect(result.unplaced).toBe(0);
      expect(await slotsOfSubject(maths)).toHaveLength(6);
    });

    it('stays a preference — an early subject is still placed late if it must be', async () => {
      await models[SubjectOffering.name].collection.updateOne(
        { _id: maths._id }, { $set: { slotPreference: 'early', periodsPerWeek: 20 } },
      );
      // maths(20) + science(4) = 24; fill the remaining 11 to match 35.
      await fillGradeFour(11);
      await assign(teachers.fatima, maths);

      const result: any = await commitFor(classes.a);

      // 20 periods cannot all be early in a 7-period day; it schedules them
      // anyway rather than refusing.
      expect(result.written).toBeGreaterThan(10);
      const slots = await slotsOfSubject(maths);
      expect(Math.max(...slots)).toBeGreaterThan(3);
    });
  });

  describe('the DB is the safety net', () => {
    it('rejects a second lecture in the same class slot', async () => {
      await models[Lecture.name].createIndexes();
      const base = {
        classId: classes.a, subjectOfferingId: maths._id, termId,
        teacherId: teachers.fatima, dayOfWeek: 'sunday', slot: 1,
        preparation: [], schoolId,
      };
      await models[Lecture.name].collection.insertOne({ ...base });

      await expect(
        models[Lecture.name].collection.insertOne({
          ...base, teacherId: teachers.jihan, subjectOfferingId: science._id,
        }),
      ).rejects.toMatchObject({ code: 11000 });
    });

    it('rejects the same teacher in two classes at once', async () => {
      await models[Lecture.name].createIndexes();
      const base = {
        subjectOfferingId: maths._id, termId, teacherId: teachers.fatima,
        dayOfWeek: 'sunday', slot: 1, preparation: [], schoolId,
      };
      await models[Lecture.name].collection.insertOne({ ...base, classId: classes.a });

      await expect(
        models[Lecture.name].collection.insertOne({ ...base, classId: classes.b }),
      ).rejects.toMatchObject({ code: 11000 });
    });

    it('still allows two unstaffed slots at the same time', async () => {
      await models[Lecture.name].createIndexes();
      const base = {
        subjectOfferingId: maths._id, termId, teacherId: null,
        dayOfWeek: 'monday', slot: 2, preparation: [], schoolId,
      };
      await models[Lecture.name].collection.insertOne({ ...base, classId: classes.a });
      // The teacher index is partial on teacherId != null, so "needs a
      // teacher" does not collide with itself across classes.
      await expect(
        models[Lecture.name].collection.insertOne({ ...base, classId: classes.b }),
      ).resolves.toBeDefined();
    });
  });

  describe('teacher assignment uniqueness', () => {
    it('allows one teacher on two sections of the same grade', async () => {
      await models[TeacherAssignment.name].createIndexes();
      // The old key was (schoolId, teacherId, subjectOfferingId), which made
      // this impossible — the very case classId exists for.
      await assign(teachers.fatima, maths, classes.a);
      await expect(assign(teachers.fatima, maths, classes.b)).resolves.toBeDefined();
    });

    it('still rejects the exact same assignment twice', async () => {
      await models[TeacherAssignment.name].createIndexes();
      await assign(teachers.fatima, maths, classes.a);
      await expect(assign(teachers.fatima, maths, classes.a)).rejects.toMatchObject({
        code: 11000,
      });
    });
  });
});
