import { BadRequestException } from '@nestjs/common';
import * as mongoose from 'mongoose';
import { GenerateTimetableDto } from './dto/generate-timetable.dto';
import { TimetableDeps } from './timetable-dependencies';
import { TimetablePersistenceService } from './timetable-persistence.service';
import { TimetableRules } from './timetable-rules';
import { TimetableSearchService } from './timetable-search.service';
import {
  ExistingLecture,
  Problem,
  ProblemType,
  TimetableId,
  TimetableOperations,
} from './timetable-types';

export class TimetableGenerationService {
  constructor(
    private readonly deps: () => TimetableDeps,
    private readonly ops: TimetableOperations,
    private readonly rules: TimetableRules,
    private readonly search: TimetableSearchService,
    private readonly persistence: TimetablePersistenceService,
  ) {}
  private get lectureModel() {
    return this.deps().lectureModel;
  }

  /**
   * Builds a timetable for the term.
   *
   * The search is greedy with bounded backtracking, ordered most-constrained
   * first: the periods belonging to the busiest teachers go down before the
   * easy ones, because those are what run out of room if left until last.
   *
   * Hard constraints are checked here and enforced again by the unique indexes
   * on Lecture, so a bug in the search cannot produce a double-booking — the
   * write is simply rejected.
   *
   * `preview` returns the grid and writes nothing.
   */
  async generate(dto: GenerateTimetableDto, schoolId: TimetableId) {
    const mode = dto.mode ?? 'preview';
    const onExisting = dto.onExisting ?? 'skip';
    const maxSamePerDay = dto.maxSamePerDay ?? 1;
    const includeUnstaffed = dto.includeUnstaffed ?? true;

    const capacity = await this.ops.getCapacity(schoolId);
    const { classes, requirements } = await this.ops.buildRequirements(
      dto.termId,
      dto.classIds,
    );

    // Each class gets the capacity of its own stage. `capacity` above stays
    // the school's, for the messages and the grid that speak about the week
    // in general.
    const { byClass: capacityByClass } = await this.ops.getCapacityByClass(
      schoolId,
      classes.map((c) => String(c._id ?? c.classId)),
    );

    const problems: Problem[] = [];

    if (capacity.workingDays.length === 0) {
      throw new BadRequestException(
        'The school week has no working days configured, so there is nowhere to place a lesson.',
      );
    }

    // ---- decide which classes we are allowed to touch ----
    const termObjectId = new mongoose.Types.ObjectId(dto.termId);
    const existing = await this.lectureModel
      .find({ termId: termObjectId })
      .select('classId teacherId dayOfWeek slot')
      .lean<ExistingLecture[]>()
      .exec();

    const classesWithLectures = new Set(existing.map((l) => String(l.classId)));
    const skipped: string[] = [];

    let planned = requirements.filter((r) => r.periodsPerWeek > 0);
    if (!includeUnstaffed) {
      planned = planned.filter((r) => r.teacherId);
    }

    if (onExisting === 'skip') {
      const before = new Set(planned.map((r) => r.classId));
      planned = planned.filter((r) => !classesWithLectures.has(r.classId));
      for (const classId of before) {
        if (classesWithLectures.has(classId)) skipped.push(classId);
      }
    }

    const classesBeingGenerated = classes.filter(
      (cls) =>
        onExisting === 'replace' || !classesWithLectures.has(String(cls._id)),
    );
    const classPlan = this.rules.evaluateClassPlans(
      classesBeingGenerated,
      requirements,
      capacity.slotsPerWeek,
      requirements.some((requirement) => requirement.periodsPerWeek > 0),
      new Map(
        [...capacityByClass.entries()].map(([id, cap]) => [
          id,
          cap.slotsPerWeek,
        ]),
      ),
    );
    problems.push(...classPlan.problems);

    // Excluding an unstaffed subject removes real periods from the generated
    // grid even when the teaching plan itself adds up perfectly. That option
    // is useful for a draft preview, but committing it would recreate the very
    // holes the equality rule exists to prevent.
    if (!includeUnstaffed) {
      const generatedClassIds = new Set(
        classesBeingGenerated.map((cls) => String(cls._id)),
      );
      const omittedByClass = new Map<
        string,
        {
          className: string;
          gradeLevelId: string;
          periods: number;
        }
      >();

      for (const requirement of requirements) {
        if (
          requirement.teacherId ||
          requirement.periodsPerWeek <= 0 ||
          !generatedClassIds.has(requirement.classId)
        ) {
          continue;
        }

        const current = omittedByClass.get(requirement.classId) ?? {
          className: requirement.className,
          gradeLevelId: requirement.gradeLevelId,
          periods: 0,
        };
        current.periods += requirement.periodsPerWeek;
        omittedByClass.set(requirement.classId, current);
      }

      for (const [classId, omitted] of omittedByClass) {
        problems.push({
          type: 'unstaffed_excluded',
          message: `${omitted.className} would omit ${omitted.periods} planned periods because includeUnstaffed is false. Assign teachers or include unstaffed subjects before committing.`,
          blocking: true,
          classId,
          className: omitted.className,
          gradeLevelId: omitted.gradeLevelId,
          omitted: omitted.periods,
        });
      }
    }

    if (planned.length === 0) {
      return {
        mode,
        termId: dto.termId,
        ...capacity,
        placed: 0,
        unplaced: 0,
        skippedClasses: skipped.length,
        classes: [],
        classPlans: classPlan.rows,
        problems: [
          ...problems,
          {
            type: 'nothing_planned' as ProblemType,
            message:
              skipped.length > 0
                ? 'Every class in scope already has a timetable. Use onExisting: "replace" to rebuild them.'
                : 'Nothing to schedule: no subject in this term has periodsPerWeek set.',
            blocking: true,
          },
        ],
        written: false,
      };
    }

    // Preview remains useful while the manager is editing: it shows the grid
    // and the exact missing/excess count. Commit is the point at which the
    // draft becomes the school's timetable, so an incomplete plan must never
    // write a partial week.
    if (mode === 'commit' && problems.some((problem) => problem.blocking)) {
      return {
        mode: 'commit',
        termId: dto.termId,
        ...capacity,
        placed: 0,
        written: 0,
        failed: 0,
        deleted: 0,
        unplaced: 0,
        skippedClasses: skipped.length,
        classes: [],
        classPlans: classPlan.rows,
        problems,
      };
    }

    const { placements, unplaced, completed } = await this.search.solve(
      planned,
      capacity,
      capacityByClass,
      existing,
      onExisting,
      maxSamePerDay,
      dto.termId,
    );

    if (!completed && unplaced.length === 0) {
      problems.push({
        type: 'search_exhausted',
        message:
          'The search ran out of steps before placing everything. The plan is probably too tight to fit — check /lectures/feasibility.',
        blocking: mode === 'commit',
      });
    }

    for (const requirement of unplaced) {
      problems.push({
        type: 'no_slot_left',
        message: requirement.teacherName
          ? `${requirement.className} — ${requirement.subjectName}: ${requirement.teacherName} is busy in every slot this class still has free.`
          : `${requirement.className} — ${requirement.subjectName}: no free slot left in the week.`,
        blocking: mode === 'commit',
        classId: requirement.classId,
        className: requirement.className,
        subjectName: requirement.subjectName,
        teacherName: requirement.teacherName,
      });
    }

    if (skipped.length > 0) {
      problems.push({
        type: 'nothing_planned',
        message: `${skipped.length} classes already have a timetable and were left alone. Use onExisting: "replace" to rebuild them.`,
        blocking: false,
        skippedClasses: skipped.length,
      });
    }

    const grid = this.rules.toGrid(placements, capacity, capacityByClass);

    if (mode !== 'commit') {
      return {
        mode: 'preview',
        termId: dto.termId,
        ...capacity,
        placed: placements.length,
        unplaced: unplaced.length,
        skippedClasses: skipped.length,
        classes: grid,
        classPlans: classPlan.rows,
        problems,
        written: false,
      };
    }

    // A commit is all-or-nothing at the planning level. Even an exactly sized
    // curriculum can become impossible after teacher availability and existing
    // timetables are considered; writing only the placements that happened to
    // fit would still leave an official timetable with empty periods.
    if (!completed || unplaced.length > 0) {
      return {
        mode: 'commit',
        termId: dto.termId,
        ...capacity,
        placed: placements.length,
        written: 0,
        failed: 0,
        deleted: 0,
        unplaced: unplaced.length,
        skippedClasses: skipped.length,
        classes: grid,
        classPlans: classPlan.rows,
        problems,
      };
    }

    const { deleted, written, failures } = await this.persistence.commit(
      placements,
      existing,
      onExisting,
      schoolId,
      termObjectId,
    );

    if (failures.length > 0) {
      problems.push({
        type: 'no_slot_left',
        message: `${failures.length} lectures were rejected by the database as conflicts. This means something else was written for the same slot between the preview and the commit.`,
        blocking: false,
        failures: failures.slice(0, 20),
      });
    }

    return {
      mode: 'commit',
      termId: dto.termId,
      ...capacity,
      placed: placements.length,
      written,
      failed: failures.length,
      deleted,
      unplaced: unplaced.length,
      skippedClasses: skipped.length,
      classes: grid,
      classPlans: classPlan.rows,
      problems,
    };
  }
}
