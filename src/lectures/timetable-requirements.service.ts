import { BadRequestException, NotFoundException } from '@nestjs/common';
import * as mongoose from 'mongoose';
import { Class } from '../classes/schemas/class.schema';
import { TimetableDeps } from './timetable-dependencies';
import {
  BuiltRequirements,
  ConflictingPin,
  OtherTermOffering,
  Requirement,
  StrayPin,
  TimetableClass,
  TimetableId,
  TimetableOffering,
  TimetableOperations,
  TimetableSubject,
  TimetableTeacher,
  TimetableTerm,
  TraceAssignment,
} from './timetable-types';

export class TimetableRequirementsService {
  constructor(
    private readonly deps: () => TimetableDeps,
    private readonly ops: TimetableOperations,
  ) {}
  private get termModel() {
    return this.deps().termModel;
  }
  private get classModel() {
    return this.deps().classModel;
  }
  private get subjectOfferingModel() {
    return this.deps().subjectOfferingModel;
  }
  private get teacherAssignmentModel() {
    return this.deps().teacherAssignmentModel;
  }
  private get teacherModel() {
    return this.deps().teacherModel;
  }

  /**
   * Expands the teaching plan and the assignment sheet into the concrete list
   * of "this class needs N periods of this subject, taught by this teacher".
   *
   * Both the feasibility check and the generator run off this same list. If
   * they resolved teachers differently, a check that passed could still be
   * followed by a generation that failed, and nobody would trust either.
   */
  async buildRequirements(
    termId: string,
    classIds?: string[],
  ): Promise<BuiltRequirements> {
    const term = await this.termModel
      .findById(termId)
      .lean<TimetableTerm>()
      .exec();
    if (!term) {
      throw new NotFoundException(`Term ${termId} not found`);
    }

    const classFilter: mongoose.FilterQuery<Class> = {
      academicYearId: term.academicYearId,
      isActive: true,
    };
    if (classIds?.length) {
      classFilter._id = {
        $in: classIds.map((id) => new mongoose.Types.ObjectId(id)),
      };
    }

    const classes = await this.classModel
      .find(classFilter)
      .select('name gradeLevelId roomNumber')
      .lean<TimetableClass[]>()
      .exec();

    if (classes.length === 0) {
      throw new BadRequestException(
        'No active classes found for this term. Create classes for the academic year first.',
      );
    }

    const offerings = await this.subjectOfferingModel
      .find({ termId: new mongoose.Types.ObjectId(termId) })
      .populate('subjectId', 'subjectName')
      .lean<TimetableOffering[]>()
      .exec();

    const assignments = await this.teacherAssignmentModel
      .find({ subjectOfferingId: { $in: offerings.map((o) => o._id) } })
      .lean()
      .exec();

    /*
     * An offering is subject × grade × TERM, so an assignment made last term
     * points at a different offering id and cannot cover this one. That looks
     * identical to "nobody is assigned" and is the likeliest reason a section
     * comes back unstaffed while its neighbour resolves fine — so find those
     * rows and name the term, rather than leaving it a mystery.
     */
    const sameSubjectElsewhere = await this.subjectOfferingModel
      .find({
        termId: { $ne: new mongoose.Types.ObjectId(termId) },
        subjectId: {
          $in: offerings.map((o) => o.subjectId?._id ?? o.subjectId),
        },
        gradeLevelId: { $in: offerings.map((o) => o.gradeLevelId) },
      })
      .populate('termId', 'name order')
      .lean<OtherTermOffering[]>()
      .exec();

    const strandedAssignments =
      sameSubjectElsewhere.length === 0
        ? []
        : await this.teacherAssignmentModel
            .find({
              subjectOfferingId: {
                $in: sameSubjectElsewhere.map((o) => o._id),
              },
            })
            .lean()
            .exec();

    const strandedKey = (
      subjectId: TimetableId | TimetableSubject,
      gradeLevelId: TimetableId,
    ) => `${String(subjectId)}|${String(gradeLevelId)}`;
    const strandedBy = new Map<
      string,
      { termName: string; teacherId: string }
    >();
    for (const assignment of strandedAssignments) {
      const offering = sameSubjectElsewhere.find(
        (o) => String(o._id) === String(assignment.subjectOfferingId),
      );
      if (!offering) continue;
      strandedBy.set(strandedKey(offering.subjectId, offering.gradeLevelId), {
        termName: offering.termId?.name ?? null,
        teacherId: String(assignment.teacherId),
      });
    }

    const teachers = await this.teacherModel
      .find({ _id: { $in: assignments.map((a) => a.teacherId) } })
      .select('name specialization')
      .lean<TimetableTeacher[]>()
      .exec();
    const teacherById = new Map(teachers.map((t) => [String(t._id), t]));

    // Assignments for one offering, split into class-pinned and grade-wide.
    const byOffering = new Map<
      string,
      { pinned: Map<string, string>; open: string[] }
    >();
    const conflictingPins: ConflictingPin[] = [];
    for (const assignment of assignments) {
      const key = String(assignment.subjectOfferingId);
      if (!byOffering.has(key)) {
        byOffering.set(key, { pinned: new Map(), open: [] });
      }
      const entry = byOffering.get(key);
      if (assignment.classId) {
        const pinnedClass = String(assignment.classId);
        if (entry.pinned.has(pinnedClass)) {
          // Two teachers pinned to the same class: the second used to
          // overwrite the first with no trace, which reads as the first
          // teacher's assignment having vanished.
          conflictingPins.push({
            subjectOfferingId: key,
            classId: pinnedClass,
            teacherIds: [
              entry.pinned.get(pinnedClass),
              String(assignment.teacherId),
            ],
          });
        }
        entry.pinned.set(pinnedClass, String(assignment.teacherId));
      } else {
        entry.open.push(String(assignment.teacherId));
      }
    }
    // Sorted so a shared grade is split the same way on every run — a
    // generator that reshuffles teachers between previews is unusable.
    for (const entry of byOffering.values()) entry.open.sort();

    const offeringsByGrade = new Map<string, TimetableOffering[]>();
    for (const offering of offerings) {
      const key = String(offering.gradeLevelId);
      if (!offeringsByGrade.has(key)) offeringsByGrade.set(key, []);
      offeringsByGrade.get(key).push(offering);
    }

    const requirements: Requirement[] = [];
    const sharedOfferings: BuiltRequirements['sharedOfferings'] = [];
    const strayPins: StrayPin[] = [];

    for (const offering of offerings) {
      const gradeClasses = classes.filter(
        (c) => String(c.gradeLevelId) === String(offering.gradeLevelId),
      );
      const entry = byOffering.get(String(offering._id));

      if (entry && entry.open.length > 1) {
        sharedOfferings.push({ offering, teacherIds: entry.open });
      }

      if (entry) {
        const gradeClassIds = new Set(gradeClasses.map((c) => String(c._id)));
        for (const pinnedClassId of entry.pinned.keys()) {
          if (!gradeClassIds.has(pinnedClassId)) {
            strayPins.push({
              subjectOfferingId: String(offering._id),
              subjectName: offering.subjectId?.subjectName ?? null,
              classId: pinnedClassId,
              teacherId: entry.pinned.get(pinnedClassId),
            });
          }
        }
      }

      gradeClasses.forEach((cls, index) => {
        const classKey = String(cls._id);

        let teacherId: string | null = null;
        if (entry?.pinned.has(classKey)) {
          teacherId = entry.pinned.get(classKey);
        } else if (entry?.open.length === 1) {
          teacherId = entry.open[0];
        } else if (entry?.open.length > 1) {
          // Several teachers share the grade with nobody pinned. Spread the
          // sections round-robin rather than pile them on the first teacher.
          teacherId = entry.open[index % entry.open.length];
        }

        requirements.push({
          classId: classKey,
          className: cls.name,
          subjectOfferingId: String(offering._id),
          subjectName: offering.subjectId?.subjectName ?? '—',
          gradeLevelId: String(offering.gradeLevelId),
          teacherId,
          teacherName: teacherId
            ? (teacherById.get(teacherId)?.name ?? null)
            : null,
          periodsPerWeek: offering.periodsPerWeek ?? 0,
          slotPreference: offering.slotPreference ?? 'any',
          assignedInOtherTerm: teacherId
            ? null
            : (strandedBy.get(
                strandedKey(
                  offering.subjectId?._id ?? offering.subjectId,
                  offering.gradeLevelId,
                ),
              )?.termName ?? null),
        });
      });
    }

    return {
      term,
      classes,
      offerings,
      requirements,
      sharedOfferings,
      teacherById,
      byOffering,
      conflictingPins,
      strayPins,
    };
  }

  /**
   * Shows exactly what the teacher resolver sees, for one class.
   *
   * When a section comes back unstaffed and the data looks right on screen,
   * the answer is always in the difference between what the screen shows and
   * what the resolver reads: which offering an assignment actually points at,
   * whether its classId is null or set, and which grade a class really
   * belongs to. Guessing at that from the outside is what turned one field
   * report into a long exchange.
   */
  async traceAssignments(
    termId: string,
    classId: string,
    schoolId: TimetableId,
  ) {
    // Deliberately unfiltered: the whole point is to show whether a pin aims
    // at a class in this grade, which cannot be seen from inside a one-class
    // slice.
    const built = await this.ops.buildRequirements(termId);
    const cls = built.classes.find((c) => String(c._id) === String(classId));

    if (!cls) {
      throw new NotFoundException(
        `Class ${classId} is not an active class in this term's academic year.`,
      );
    }

    const allAssignments = await this.teacherAssignmentModel
      .find({ teacherId: { $exists: true } })
      .populate('teacherId', 'name')
      .populate({
        path: 'subjectOfferingId',
        populate: [
          { path: 'subjectId', select: 'subjectName isActivity' },
          { path: 'gradeLevelId', select: 'name' },
          { path: 'termId', select: 'name order' },
        ],
      })
      .lean<TraceAssignment[]>()
      .exec();

    const subjects = built.requirements
      .filter((r) => r.classId === String(classId))
      .map((requirement) => {
        const entry = built.byOffering.get(requirement.subjectOfferingId);

        return {
          subjectName: requirement.subjectName,
          subjectOfferingId: requirement.subjectOfferingId,
          periodsPerWeek: requirement.periodsPerWeek,
          resolvedTeacherId: requirement.teacherId,
          resolvedTeacherName: requirement.teacherName,
          resolvedBy: requirement.teacherId
            ? entry?.pinned?.has(String(classId))
              ? 'pinned to this class'
              : entry?.open?.length === 1
                ? 'grade-wide assignment'
                : 'grade-wide, shared round-robin'
            : 'nothing matched',
          assignmentsOnThisOffering: {
            pinnedToAClass: [...(entry?.pinned?.entries() ?? [])].map(
              ([pinnedClassId, teacherId]) => ({
                classId: pinnedClassId,
                isThisClass: String(pinnedClassId) === String(classId),
                teacherId,
                teacherName: built.teacherById.get(teacherId)?.name ?? null,
              }),
            ),
            gradeWide: (entry?.open ?? []).map((teacherId: string) => ({
              teacherId,
              teacherName: built.teacherById.get(teacherId)?.name ?? null,
            })),
          },
        };
      });

    // Every assignment in the school, so a row pointing at the wrong term or
    // the wrong grade is visible rather than inferred.
    const allRows = allAssignments.map((a) => ({
      assignmentId: String(a._id),
      teacherName: a.teacherId?.name ?? null,
      subjectName: a.subjectOfferingId?.subjectId?.subjectName ?? null,
      gradeName: a.subjectOfferingId?.gradeLevelId?.name ?? null,
      gradeLevelId: String(a.subjectOfferingId?.gradeLevelId?._id ?? ''),
      termName: a.subjectOfferingId?.termId?.name ?? null,
      termId: String(a.subjectOfferingId?.termId?._id ?? ''),
      subjectOfferingId: String(
        a.subjectOfferingId?._id ?? a.subjectOfferingId,
      ),
      classId: a.classId ? String(a.classId) : null,
      classIdPresent: Object.prototype.hasOwnProperty.call(a, 'classId'),
      matchesThisTerm:
        String(a.subjectOfferingId?.termId?._id ?? '') === String(termId),
      matchesThisGrade:
        String(a.subjectOfferingId?.gradeLevelId?._id ?? '') ===
        String(cls.gradeLevelId),
    }));

    return {
      class: {
        classId: String(cls._id),
        name: cls.name,
        gradeLevelId: String(cls.gradeLevelId),
      },
      termId,
      classesInThisGrade: built.classes
        .filter((c) => String(c.gradeLevelId) === String(cls.gradeLevelId))
        .map((c) => ({ classId: String(c._id), name: c.name })),
      subjects,
      allAssignmentsInSchool: allRows,
      hint:
        'For a subject resolving to nothing: find its rows in ' +
        'allAssignmentsInSchool and check matchesThisTerm and matchesThisGrade. ' +
        'A row with classId set to a class not listed in classesInThisGrade is ' +
        'pinned somewhere it cannot apply.',
    };
  }
}
