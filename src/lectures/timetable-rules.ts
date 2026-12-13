import * as mongoose from 'mongoose';
import { TimetableDeps } from './timetable-dependencies';
import {
  Placement,
  Problem,
  Requirement,
  TimetableClass,
} from './timetable-types';

/** Shared capacity checks, availability rules and response grids. */
export class TimetableRules {
  constructor(private readonly deps: () => TimetableDeps) {}
  private get teacherConstraintModel() {
    return this.deps().teacherConstraintModel;
  }

  /**
   * "teacherId|day|slot" for every cell a teacher may not occupy this term.
   *
   * Flattened to one lookup set rather than kept as blocks: this is consulted
   * once per candidate slot per lesson, which is tens of thousands of times in
   * a normal run.
   */
  async loadTeacherBlocks(termId: string): Promise<Set<string>> {
    const rows = await this.teacherConstraintModel
      .find({ termId: new mongoose.Types.ObjectId(String(termId)) })
      .lean()
      .exec();

    const blocked = new Set<string>();
    for (const row of rows) {
      for (const block of row.unavailable ?? []) {
        if (!block?.day) continue;
        if (!block.slots?.length) {
          // No slots named means the whole day, however long the day is.
          blocked.add(`${String(row.teacherId)}|${block.day}|*`);
          continue;
        }
        for (const slot of block.slots) {
          blocked.add(`${String(row.teacherId)}|${block.day}|${slot}`);
        }
      }
    }
    return blocked;
  }

  /** Whether this teacher is barred from this cell. */
  isBlocked(
    blocked: Set<string>,
    teacherId: string | null,
    day: string,
    slot: number,
  ): boolean {
    if (!teacherId || blocked.size === 0) return false;
    return (
      blocked.has(`${teacherId}|${day}|*`) ||
      blocked.has(`${teacherId}|${day}|${slot}`)
    );
  }

  /**
   * Compare every class's teaching plan with the real number of slots in its
   * week. Subject offerings are configured per grade, then expanded to every
   * class in that grade by buildRequirements(), so checking the expanded rows
   * also tells the caller exactly which classes an incomplete grade plan would
   * leave with holes.
   *
   * A timetable is complete only on equality. The old <= check correctly
   * rejected an overloaded week, but treated 35 planned lessons in a 40-slot
   * week as feasible and the generator consequently left five empty cells.
   */
  evaluateClassPlans(
    classes: TimetableClass[],
    requirements: Requirement[],
    /**
     * The school's week, used for a class whose own stage says nothing.
     */
    slotsPerWeek: number,
    reportEmptyPlans = true,
    /**
     * Each class's own week, where its stage runs a different day.
     *
     * Without this every class was measured against one number, so a
     * kindergarten planning its real seventy periods was reported as
     * overbooked against the primary's forty — and a school reading that
     * message would have cut the plan to fit a day the kindergarten does
     * not work.
     */
    slotsPerWeekByClass?: Map<string, number>,
  ) {
    const problems: Problem[] = [];

    const rows = classes.map((cls) => {
      const demand = requirements
        .filter((r) => r.classId === String(cls._id))
        .reduce((sum, r) => sum + Math.max(0, r.periodsPerWeek ?? 0), 0);

      const classSlots =
        slotsPerWeekByClass?.get(String(cls._id)) ?? slotsPerWeek;

      const missing = Math.max(0, classSlots - demand);
      const excess = Math.max(0, demand - classSlots);
      const ok = demand === classSlots;

      if (demand > classSlots) {
        problems.push({
          type: 'class_overbooked',
          message: `${cls.name} needs ${demand} periods a week but only has ${classSlots} slots.`,
          blocking: true,
          classId: String(cls._id),
          className: cls.name,
          gradeLevelId: String(cls.gradeLevelId),
          required: demand,
          capacity: classSlots,
          excess,
        });
      } else if (demand < classSlots && (reportEmptyPlans || demand > 0)) {
        problems.push({
          type: 'class_underfilled',
          message: `${cls.name} has ${demand} planned periods but its week has ${classSlots} slots. Add ${missing} periods to the grade's teaching plan.`,
          blocking: true,
          classId: String(cls._id),
          className: cls.name,
          gradeLevelId: String(cls.gradeLevelId),
          required: demand,
          capacity: classSlots,
          missing,
        });
      }

      return {
        classId: String(cls._id),
        name: cls.name,
        gradeLevelId: String(cls.gradeLevelId),
        demand,
        // This class's own week, so the row and the message above cannot
        // disagree about how many slots it has.
        capacity: classSlots,
        free: classSlots - demand,
        missing,
        excess,
        ok,
      };
    });

    return { rows, problems };
  }

  /** Reshapes a flat placement list into one grid per class, for rendering. */
  toGrid(
    placements: Placement[],
    capacity: {
      workingDays: string[];
      periodsPerDay: number;
      periodsByDay?: Record<string, number>;
    },
    /**
     * Each class's own day, where its stage runs a different one.
     *
     * The same reason this function already renders a six-period Thursday
     * as six cells: drawing a kindergarten's fourteen-period day onto the
     * primary's eight-cell grid would hide six real periods, and drawing
     * the primary onto fourteen would invent six that do not exist.
     */
    capacityByClass?: Map<
      string,
      { periodsPerDay: number; periodsByDay?: Record<string, number> }
    >,
  ) {
    const byClass = new Map<string, Placement[]>();
    for (const placement of placements) {
      if (!byClass.has(placement.classId)) byClass.set(placement.classId, []);
      byClass.get(placement.classId).push(placement);
    }

    return [...byClass.entries()]
      .map(([classId, rows]) => {
        const own = capacityByClass?.get(String(classId)) ?? capacity;
        return {
          classId,
          className: rows[0].className,
          periods: rows.length,
          days: capacity.workingDays.map((day) => ({
            dayOfWeek: day,
            // Render this day's real length. Padding a six-period day out to
            // eight would show two empty periods that do not exist.
            slots: Array.from(
              { length: own.periodsByDay?.[day] ?? own.periodsPerDay },
              (_, i) => {
                const slot = i + 1;
                const hit = rows.find(
                  (r) => r.dayOfWeek === day && r.slot === slot,
                );
                return hit
                  ? {
                      slot,
                      subjectOfferingId: hit.subjectOfferingId,
                      subjectName: hit.subjectName,
                      teacherId: hit.teacherId,
                      teacherName: hit.teacherName,
                    }
                  : {
                      slot,
                      subjectOfferingId: null,
                      subjectName: null,
                      teacherId: null,
                      teacherName: null,
                    };
              },
            ),
          })),
        };
      })
      .sort((a, b) => a.className.localeCompare(b.className, 'ar'));
  }
}
