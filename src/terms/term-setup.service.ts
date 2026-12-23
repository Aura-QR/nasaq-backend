import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Term } from './schemas/term.schema';
import { SubjectOffering } from '../subject-offerings/schemas/subject-offering.schema';
import { TeacherAssignment } from '../teacher-assignments/schemas/teacher-assignment.schema';
import { Lecture } from '../lectures/schemas/lecture.schema';
import { GradesCriteria } from '../grades-criteria/schemas/grades-criteria.schema';
import { TeacherConstraint } from '../teacher-constraints/schemas/teacher-constraint.schema';
import { Teacher } from '../teachers/schemas/teacher.schema';
import { Class } from '../classes/schemas/class.schema';

const key = (...parts: any[]) => parts.map((p) => String(p ?? '')).join('|');

/**
 * «تجهيز الترم من ترم سابق» — carries a term's set-up into another term of
 * the same year.
 *
 * Subjects, teacher assignments and the timetable all belong to one term, so
 * a new term starts with none of them. Subjects could be copied only between
 * years, and the timetable copy refuses a term that has no subjects, so a
 * school had to enter term two by hand.
 *
 * Copied: subjects, grade distributions, teacher assignments, teacher
 * availability, timetable. Never copied: marks, exams, attendance, lesson
 * plans, digital content. They stay with the term they were recorded in.
 *
 * What the target already has always wins: a subject already offered, a
 * subject someone is already assigned to, a class that already has a
 * timetable are left as they are. Nothing is updated or deleted.
 */
@Injectable()
export class TermSetupService {
  constructor(
    @InjectModel(Term.name) private readonly termModel: Model<Term>,
    @InjectModel(SubjectOffering.name) private readonly offeringModel: Model<SubjectOffering>,
    @InjectModel(TeacherAssignment.name) private readonly assignmentModel: Model<TeacherAssignment>,
    @InjectModel(Lecture.name) private readonly lectureModel: Model<Lecture>,
    @InjectModel(GradesCriteria.name) private readonly criteriaModel: Model<GradesCriteria>,
    @InjectModel(TeacherConstraint.name) private readonly constraintModel: Model<TeacherConstraint>,
    @InjectModel(Teacher.name) private readonly teacherModel: Model<Teacher>,
    @InjectModel(Class.name) private readonly classModel: Model<Class>,
  ) {}

  /** Nothing is written unless `dryRun` is explicitly false. */
  async prepareFrom(targetTermId: string, sourceTermId: string, dryRun = true) {
    const { source, target } = await this.loadTerms(targetTermId, sourceTermId);
    const { docs, summary } = await this.plan(source, target);

    if (!dryRun) await this.write(docs);

    return {
      message: dryRun ? 'تم تجهيز ملخص النسخ' : `تم تجهيز «${target.name}» من «${source.name}» بنجاح`,
      data: {
        dryRun,
        source: { id: String(source._id), name: source.name },
        target: { id: String(target._id), name: target.name },
        ...summary,
      },
    };
  }

  private async loadTerms(targetTermId: string, sourceTermId: string) {
    if (!Types.ObjectId.isValid(targetTermId) || !Types.ObjectId.isValid(sourceTermId)) {
      throw new BadRequestException('معرّف الفصل الدراسي غير صالح');
    }
    if (String(targetTermId) === String(sourceTermId)) {
      throw new BadRequestException('اختر فصلين دراسيين مختلفين');
    }
    const [target, source]: any[] = await Promise.all([
      this.termModel.findById(targetTermId).lean().exec(),
      this.termModel.findById(sourceTermId).lean().exec(),
    ]);
    if (!target || !source) throw new NotFoundException('الفصل الدراسي غير موجود');
    // Classes belong to a year: across years the timetable has to be matched
    // by class name, which the existing copy already does.
    if (String(target.academicYearId) !== String(source.academicYearId)) {
      throw new BadRequestException('يجب أن يكون الفصلان الدراسيان في السنة الدراسية نفسها');
    }
    if (target.status === 'closed') {
      throw new BadRequestException('لا يمكن تجهيز فصل دراسي مغلق');
    }
    return { source, target };
  }

  private async plan(source: any, target: any) {
    const [sourceOfferings, targetOfferings]: any[][] = await Promise.all([
      this.offeringModel.find({ termId: source._id }).lean().exec(),
      this.offeringModel.find({ termId: target._id }).lean().exec(),
    ]);
    if (!sourceOfferings.length) {
      throw new BadRequestException(`لا توجد مواد في «${source.name}» لنسخها`);
    }

    // ── subjects, and which target subject each source subject becomes
    const existingOffering = new Map(
      targetOfferings.map((o) => [key(o.subjectId, o.gradeLevelId), o._id]),
    );
    const offeringMap = new Map<string, Types.ObjectId>();
    const offerings: any[] = [];
    for (const o of sourceOfferings) {
      const existing = existingOffering.get(key(o.subjectId, o.gradeLevelId));
      const _id = existing ?? new Types.ObjectId();
      offeringMap.set(String(o._id), _id);
      if (existing) continue;
      offerings.push({
        _id,
        subjectId: o.subjectId,
        gradeLevelId: o.gradeLevelId,
        termId: target._id,
        periodsPerWeek: o.periodsPerWeek ?? 0,
        slotPreference: o.slotPreference ?? 'any',
        assessmentType: o.assessmentType ?? null,
      });
    }

    const sourceIds = sourceOfferings.map((o) => o._id);
    const targetIds = [...offeringMap.values()];
    const [
      sourceAssignments, targetAssignments, sourceCriteria, targetCriteria,
      sourceConstraints, targetConstraints, sourceLectures, targetLectures, teachers, classes,
    ]: any[][] = await Promise.all([
      this.assignmentModel.find({ subjectOfferingId: { $in: sourceIds } }).lean().exec(),
      this.assignmentModel.find({ subjectOfferingId: { $in: targetIds } }).lean().exec(),
      this.criteriaModel.find({ subjectOfferingId: { $in: sourceIds } }).lean().exec(),
      this.criteriaModel.find({ subjectOfferingId: { $in: targetIds } }).lean().exec(),
      this.constraintModel.find({ termId: source._id }).lean().exec(),
      this.constraintModel.find({ termId: target._id }).lean().exec(),
      this.lectureModel.find({ termId: source._id }).lean().exec(),
      this.lectureModel.find({ termId: target._id }).lean().exec(),
      this.teacherModel.find({ isActive: { $ne: false } }).select('_id').lean().exec(),
      this.classModel.find({ academicYearId: source.academicYearId }).select('name').lean().exec(),
    ]);
    // A teacher who left is not given next term's periods.
    const working = new Set(teachers.map((t) => String(t._id)));
    const classNames = new Map(classes.map((c) => [String(c._id), c.name]));

    // ── teacher assignments
    const staffed = new Set(targetAssignments.map((a) => String(a.subjectOfferingId)));
    const assignments = sourceAssignments
      .filter((a) => working.has(String(a.teacherId)))
      .filter((a) => !a.classId || classNames.has(String(a.classId)))
      .filter((a) => !staffed.has(String(offeringMap.get(String(a.subjectOfferingId)))))
      .map((a) => ({
        teacherId: a.teacherId,
        subjectOfferingId: offeringMap.get(String(a.subjectOfferingId)),
        classId: a.classId ?? null,
      }));

    // ── grade distributions
    const graded = new Set(targetCriteria.map((c) => String(c.subjectOfferingId)));
    const criteria = sourceCriteria
      .filter((c) => !graded.has(String(offeringMap.get(String(c.subjectOfferingId)))))
      .map(({ _id, createdAt, updatedAt, __v, ...rest }) => ({
        ...rest,
        subjectOfferingId: offeringMap.get(String(rest.subjectOfferingId)),
      }));

    // ── teacher availability
    const constrained = new Set(targetConstraints.map((c) => String(c.teacherId)));
    const constraints = sourceConstraints
      .filter((c) => working.has(String(c.teacherId)) && !constrained.has(String(c.teacherId)))
      .map((c) => ({
        teacherId: c.teacherId,
        termId: target._id,
        unavailable: c.unavailable ?? [],
        note: c.note ?? '',
      }));

    // ── timetable: class by class, never into one that already has periods
    const scheduled = new Set(targetLectures.map((l) => String(l.classId)));
    const busy = new Set(
      targetLectures.filter((l) => l.teacherId).map((l) => key(l.teacherId, l.dayOfWeek, l.slot)),
    );
    const keptClasses = new Set<string>();
    const lectures: any[] = [];
    let withoutTeacher = 0;
    for (const l of sourceLectures) {
      const classId = String(l.classId);
      const subjectOfferingId = offeringMap.get(String(l.subjectOfferingId));
      // A period of a deleted class or subject has nothing to belong to.
      if (!classNames.has(classId) || !subjectOfferingId) continue;
      if (scheduled.has(classId)) {
        keptClasses.add(classId);
        continue;
      }
      const slotKey = key(l.teacherId, l.dayOfWeek, l.slot);
      const teacherId =
        l.teacherId && working.has(String(l.teacherId)) && !busy.has(slotKey) ? l.teacherId : null;
      if (teacherId) busy.add(slotKey);
      else withoutTeacher += 1;
      lectures.push({
        classId: l.classId,
        subjectOfferingId,
        termId: target._id,
        teacherId,
        dayOfWeek: l.dayOfWeek,
        slot: l.slot,
      });
    }

    return {
      docs: { offerings, criteria, assignments, constraints, lectures },
      summary: {
        subjects: offerings.length,
        gradeDistributions: criteria.length,
        assignments: assignments.length,
        availability: constraints.length,
        lectures: lectures.length,
        lecturesWithoutTeacher: withoutTeacher,
        classes: new Set(lectures.map((l) => String(l.classId))).size,
        /** Classes left alone because the target already has their timetable. */
        keptClasses: [...keptClasses].map((id) => classNames.get(id)).sort(),
      },
    };
  }

  /**
   * All of it or none. There are no transactions here (a standalone Mongo has
   * none), so every row gets its id first, and a failure removes exactly
   * those rows.
   */
  private async write(docs: Record<'offerings' | 'criteria' | 'assignments' | 'constraints' | 'lectures', any[]>) {
    const steps: [Model<any>, any[]][] = [
      [this.offeringModel, docs.offerings],
      [this.criteriaModel, docs.criteria],
      [this.assignmentModel, docs.assignments],
      [this.constraintModel, docs.constraints],
      [this.lectureModel, docs.lectures],
    ];
    for (const [, rows] of steps) for (const row of rows) row._id ??= new Types.ObjectId();

    try {
      for (const [model, rows] of steps) if (rows.length) await model.insertMany(rows);
    } catch (error: any) {
      for (const [model, rows] of steps) {
        if (rows.length) await model.deleteMany({ _id: { $in: rows.map((r) => r._id) } }).exec();
      }
      // Someone else set up the same term between the plan and the write.
      if (error?.code === 11000) {
        throw new ConflictException('تغيّرت بيانات الفصل الدراسي أثناء التنفيذ، يرجى إعادة المحاولة');
      }
      throw error;
    }
  }
}
