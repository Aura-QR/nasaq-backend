import * as mongoose from 'mongoose';
import { TimetableDeps } from './timetable-dependencies';
import { TimetableRules } from './timetable-rules';
import { Problem, TimetableId, TimetableOperations } from './timetable-types';

export class TimetableFeasibilityService {
  constructor(
    private readonly deps: () => TimetableDeps,
    private readonly ops: TimetableOperations,
    private readonly rules: TimetableRules,
  ) {}
  private get lectureModel() {
    return this.deps().lectureModel;
  }

  /**
   * Pure arithmetic — no search. Answers "can a timetable exist at all?"
   *
   * A teacher needing more periods than the week holds is not a hard search
   * problem, it is a subtraction, and saying so up front is the difference
   * between a fixable message and a solver that just runs out of options.
   */
  async getFeasibility(
    termId: string,
    schoolId: TimetableId,
    classIds?: string[],
  ) {
    const capacity = await this.ops.getCapacity(schoolId);
    const {
      classes,
      requirements,
      sharedOfferings,
      conflictingPins,
      strayPins,
    } = await this.ops.buildRequirements(termId, classIds);

    // Each class measured against its own stage's week, not the school's.
    const { byClass: capacityByClass } = await this.ops.getCapacityByClass(
      schoolId,
      classes.map((c) => String(c._id)),
    );
    const slotsPerWeekByClass = new Map(
      [...capacityByClass.entries()].map(([id, cap]) => [id, cap.slotsPerWeek]),
    );

    const problems: Problem[] = [];

    if (capacity.workingDays.length === 0) {
      problems.push({
        type: 'no_working_days',
        message:
          'The school week has no working days configured, so there is nowhere to place a lesson.',
        blocking: true,
      });
    }

    const planned = requirements.filter((r) => r.periodsPerWeek > 0);
    if (planned.length === 0) {
      problems.push({
        type: 'nothing_planned',
        message:
          'No subject in this term has periodsPerWeek set. Fill in the teaching plan first.',
        blocking: true,
      });
    }

    // ---- per class ----
    // A completely empty term already has the more useful nothing_planned
    // error above. Once any plan exists, a grade left at zero must still be
    // reported as underfilled rather than silently ignored.
    const classPlan = this.rules.evaluateClassPlans(
      classes,
      requirements,
      capacity.slotsPerWeek,
      planned.length > 0,
      slotsPerWeekByClass,
    );
    const classRows = classPlan.rows;
    problems.push(...classPlan.problems);

    // ---- per teacher ----
    const loadByTeacher = new Map<string, number>();
    for (const requirement of planned) {
      if (!requirement.teacherId) continue;
      loadByTeacher.set(
        requirement.teacherId,
        (loadByTeacher.get(requirement.teacherId) ?? 0) +
          requirement.periodsPerWeek,
      );
    }

    const nameByTeacher = new Map(
      planned
        .filter((r) => r.teacherId)
        .map((r) => [r.teacherId, r.teacherName ?? '—']),
    );

    // A teacher's real ceiling is the week minus whatever they blocked out, not
    // the whole week. Checking against the whole week would pass someone who is
    // available two days and assigned thirty periods.
    const teacherBlocks = await this.ops.loadTeacherBlocks(termId);
    const availableSlotsFor = (teacherId: string) => {
      if (teacherBlocks.size === 0) return capacity.slotsPerWeek;
      let free = 0;
      for (const day of capacity.workingDays) {
        for (let slot = 1; slot <= capacity.periodsByDay[day]; slot++) {
          if (!this.rules.isBlocked(teacherBlocks, teacherId, day, slot))
            free++;
        }
      }
      return free;
    };

    const teacherRows = [...loadByTeacher.entries()]
      .map(([teacherId, load]) => {
        const available = availableSlotsFor(teacherId);
        const ok = load <= available;
        if (!ok) {
          const constrained = available < capacity.slotsPerWeek;
          problems.push({
            type: 'teacher_overloaded',
            message: constrained
              ? `${nameByTeacher.get(teacherId)} is assigned ${load} periods a week but is only available for ${available} after their unavailability is taken out.`
              : `${nameByTeacher.get(teacherId)} is assigned ${load} periods a week but the week only holds ${capacity.slotsPerWeek}.`,
            blocking: true,
            teacherId,
            teacherName: nameByTeacher.get(teacherId),
            required: load,
            capacity: available,
            constrained,
          });
        }
        return {
          teacherId,
          name: nameByTeacher.get(teacherId) ?? '—',
          load,
          capacity: available,
          free: available - load,
          ok,
        };
      })
      .sort((a, b) => b.load - a.load);

    // ---- subjects nobody teaches ----
    const unassigned = planned
      .filter((r) => !r.teacherId)
      .map((r) => ({
        classId: r.classId,
        className: r.className,
        subjectOfferingId: r.subjectOfferingId,
        subjectName: r.subjectName,
        periodsPerWeek: r.periodsPerWeek,
        assignedInOtherTerm: r.assignedInOtherTerm ?? null,
      }));

    const stranded = unassigned.filter((u) => u.assignedInOtherTerm);
    if (stranded.length > 0) {
      problems.push({
        type: 'assignment_wrong_term',
        message: `${stranded.length} class-subject pairs have no teacher this term, but the same subject is assigned in ${[...new Set(stranded.map((s) => s.assignedInOtherTerm))].join(', ')}. An assignment belongs to one term — re-assign for this one.`,
        blocking: false,
        count: stranded.length,
        terms: [...new Set(stranded.map((s) => s.assignedInOtherTerm))],
      });
    }

    if (unassigned.length > 0) {
      problems.push({
        type: 'subject_unassigned',
        // Not blocking: Lecture.teacherId is nullable and means "needs a
        // teacher", so these still get a slot and show up as a visible gap.
        message: `${unassigned.length} class-subject pairs have no teacher. They will be scheduled with an empty teacher.`,
        blocking: false,
        count: unassigned.length,
      });
    }

    if (strayPins.length > 0) {
      problems.push({
        type: 'assignment_pinned_elsewhere',
        message: `${strayPins.length} assignments are pinned to a class that is not in the subject's grade, so they can never apply. The teacher looks assigned on screen and covers nothing.`,
        blocking: false,
        count: strayPins.length,
        details: strayPins.slice(0, 20),
      });
    }

    if (conflictingPins.length > 0) {
      problems.push({
        type: 'assignment_pin_conflict',
        message: `${conflictingPins.length} classes have two teachers pinned to the same subject. Only the last one counts — remove one.`,
        blocking: false,
        count: conflictingPins.length,
        details: conflictingPins.slice(0, 20),
      });
    }

    for (const shared of sharedOfferings) {
      problems.push({
        type: 'assignment_shared',
        message: `${shared.offering.subjectId?.subjectName ?? 'A subject'} has ${shared.teacherIds.length} teachers assigned to the grade with none pinned to a class. Sections will be split between them in order; pin a class to control who takes which.`,
        blocking: false,
        subjectOfferingId: String(shared.offering._id),
        teacherCount: shared.teacherIds.length,
      });
    }

    const existing = await this.lectureModel.countDocuments({
      termId: new mongoose.Types.ObjectId(termId),
    });

    return {
      termId,
      ...capacity,
      totalPeriodsNeeded: planned.reduce((sum, r) => sum + r.periodsPerWeek, 0),
      existingLectures: existing,
      classes: classRows,
      teachers: teacherRows,
      unassignedSubjects: unassigned,
      feasible: problems.every((p) => !p.blocking),
      problems,
    };
  }
}
