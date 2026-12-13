import { TimetableRules } from './timetable-rules';
import {
  ExistingLecture,
  Placement,
  Requirement,
  TimetableCapacity,
  TimetableOperations,
} from './timetable-types';

/** The existing bounded search, with its ordering, scoring and limits unchanged. */
export class TimetableSearchService {
  constructor(
    private readonly ops: TimetableOperations,
    private readonly rules: TimetableRules,
  ) {}
  async solve(
    planned: Requirement[],
    capacity: TimetableCapacity,
    capacityByClass: Map<string, TimetableCapacity>,
    existing: ExistingLecture[],
    onExisting: string,
    maxSamePerDay: number,
    termId: string,
  ) {
    const capacityFor = (classId: string) =>
      capacityByClass.get(String(classId)) ?? capacity;
    // ---- expand each requirement into individual periods ----
    const loadByTeacher = new Map<string, number>();
    for (const requirement of planned) {
      if (!requirement.teacherId) continue;
      loadByTeacher.set(
        requirement.teacherId,
        (loadByTeacher.get(requirement.teacherId) ?? 0) +
          requirement.periodsPerWeek,
      );
    }

    // How full each class's week has to be. A class needing 37 of 38 slots has
    // almost no choice about where anything goes, so it must claim its slots
    // before a roomier class takes the ones its shared teachers need.
    const demandByClass = new Map<string, number>();
    for (const requirement of planned) {
      demandByClass.set(
        requirement.classId,
        (demandByClass.get(requirement.classId) ?? 0) +
          requirement.periodsPerWeek,
      );
    }

    // Hardest first, and the tightest class is harder than the busiest
    // teacher. Ordering by teacher load alone left a subject taught by a
    // mid-load teacher to the fullest class in the school until late, by which
    // point that class's few free periods and the teacher's few free periods
    // no longer overlapped and it could not be placed at all.
    const ordered = [...planned].sort((a, b) => {
      const tightA = demandByClass.get(a.classId) ?? 0;
      const tightB = demandByClass.get(b.classId) ?? 0;
      if (tightB !== tightA) return tightB - tightA;

      const loadA = a.teacherId ? (loadByTeacher.get(a.teacherId) ?? 0) : -1;
      const loadB = b.teacherId ? (loadByTeacher.get(b.teacherId) ?? 0) : -1;
      if (loadB !== loadA) return loadB - loadA;
      if (b.periodsPerWeek !== a.periodsPerWeek)
        return b.periodsPerWeek - a.periodsPerWeek;
      // Deterministic tiebreak: two identical previews must be identical.
      return (
        a.classId.localeCompare(b.classId) ||
        a.subjectOfferingId.localeCompare(b.subjectOfferingId)
      );
    });

    const units: Requirement[] = [];
    for (const requirement of ordered) {
      for (let i = 0; i < requirement.periodsPerWeek; i++)
        units.push(requirement);
    }

    // One slot list per class, because a kindergarten class has fourteen
    // periods in a day where a primary class in the same run has eight. A
    // single shared list would have offered every class the longest day and
    // let the solver place a primary lesson in period twelve.
    const slotsByClass = new Map<string, { day: string; slot: number }[]>();
    const slotsFor = (classId: string) => {
      const key = String(classId);
      const cached = slotsByClass.get(key);
      if (cached) return cached;

      const own = capacityFor(key);
      const list: { day: string; slot: number }[] = [];
      for (const day of own.workingDays) {
        for (let slot = 1; slot <= own.periodsByDay[day]; slot++) {
          list.push({ day, slot });
        }
      }
      slotsByClass.set(key, list);
      return list;
    };
    const teacherBlocks = await this.ops.loadTeacherBlocks(termId);

    const state = {
      classBusy: new Map<string, Set<string>>(),
      teacherBusy: new Map<string, Set<string>>(),
      subjectPerDay: new Map<string, number>(),
    };

    /**
     * A teacher already standing in a classroom we are not rebuilding is not
     * free, however little we intend to touch that class.
     *
     * Existing lectures were read only to decide which classes to skip. Their
     * teachers were then treated as available, so the solver planned lessons
     * on top of them and the unique index rejected the writes — six of them on
     * a real school. Nothing corrupt landed, but six periods were lost and the
     * preview had promised them.
     *
     * Lectures belonging to classes being replaced are deleted before the
     * write, so those slots really are free and are left out here.
     */
    const replacing =
      onExisting === 'replace'
        ? new Set(planned.map((r) => r.classId))
        : new Set<string>();

    for (const lecture of existing) {
      if (!lecture.teacherId) continue;
      if (replacing.has(String(lecture.classId))) continue;
      const teacherId = String(lecture.teacherId);
      const cell = `${lecture.dayOfWeek}:${lecture.slot}`;
      if (!state.teacherBusy.has(teacherId))
        state.teacherBusy.set(teacherId, new Set());
      state.teacherBusy.get(teacherId).add(cell);
    }

    const placements: Placement[] = [];
    const unplaced: Requirement[] = [];

    // A cap, not a correctness bound: school instances are small, and an
    // instance that needs more than this is one the report should describe
    // rather than one the server should keep grinding on.
    let budget = 200_000;

    const key = (day: string, slot: number) => `${day}:${slot}`;
    const dayKey = (r: Requirement, day: string) =>
      `${r.classId}|${r.subjectOfferingId}|${day}`;

    const isFree = (requirement: Requirement, day: string, slot: number) => {
      const cell = key(day, slot);
      if (state.classBusy.get(requirement.classId)?.has(cell)) return false;
      if (
        requirement.teacherId &&
        state.teacherBusy.get(requirement.teacherId)?.has(cell)
      ) {
        return false;
      }
      // A declared unavailability is a rule, not a preference — a teacher who
      // is not in the building cannot be given a lesson however well it scores.
      if (
        this.rules.isBlocked(teacherBlocks, requirement.teacherId, day, slot)
      ) {
        return false;
      }
      return true;
    };

    const take = (requirement: Requirement, day: string, slot: number) => {
      const cell = key(day, slot);
      if (!state.classBusy.has(requirement.classId)) {
        state.classBusy.set(requirement.classId, new Set());
      }
      state.classBusy.get(requirement.classId).add(cell);

      if (requirement.teacherId) {
        if (!state.teacherBusy.has(requirement.teacherId)) {
          state.teacherBusy.set(requirement.teacherId, new Set());
        }
        state.teacherBusy.get(requirement.teacherId).add(cell);
      }

      const dk = dayKey(requirement, day);
      state.subjectPerDay.set(dk, (state.subjectPerDay.get(dk) ?? 0) + 1);
    };

    const release = (requirement: Requirement, day: string, slot: number) => {
      const cell = key(day, slot);
      state.classBusy.get(requirement.classId)?.delete(cell);
      if (requirement.teacherId) {
        state.teacherBusy.get(requirement.teacherId)?.delete(cell);
      }
      const dk = dayKey(requirement, day);
      state.subjectPerDay.set(dk, (state.subjectPerDay.get(dk) ?? 1) - 1);
    };

    /**
     * Lower is better. These are preferences, not rules — a slot that breaks
     * every one of them is still returned rather than failing the run.
     */
    const penalty = (requirement: Requirement, day: string, slot: number) => {
      let score = 0;

      // Six maths periods all on Sunday is a technically valid timetable and a
      // useless one.
      const sameToday = state.subjectPerDay.get(dayKey(requirement, day)) ?? 0;
      if (sameToday >= maxSamePerDay)
        score += 1000 * (sameToday - maxSamePerDay + 1);

      // Keep a teacher's day contiguous: a free period between two lessons is
      // time they spend waiting at school.
      if (requirement.teacherId) {
        const busy = state.teacherBusy.get(requirement.teacherId);
        if (busy?.size) {
          const before = busy.has(key(day, slot - 1));
          const after = busy.has(key(day, slot + 1));
          if (!before && !after) score += 12;
        }
      }

      // Fill from the top of the day down. A subject marked 'early' feels this
      // pull three times as hard, which is what puts core subjects ahead of
      // the rest when they compete for the same morning slot; 'late' inverts
      // it so art and PE drift toward the end of the day.
      const preference = requirement.slotPreference ?? 'any';
      if (preference === 'early') score += slot * 3;
      else if (preference === 'late') {
        // Measured against this class's own day: the last period of a
        // fourteen-period kindergarten day is 14, not the school's 8.
        const own = capacityFor(requirement.classId);
        score += ((own.periodsByDay[day] ?? own.periodsPerDay) - slot) * 3;
      } else score += slot;

      return score;
    };

    const place = (index: number): boolean => {
      if (index >= units.length) return true;
      if (budget-- <= 0) return false;

      const requirement = units[index];

      // This requirement's own class decides how long its day is.
      const candidates = slotsFor(requirement.classId)
        .filter((s) => isFree(requirement, s.day, s.slot))
        .map((s) => ({ ...s, score: penalty(requirement, s.day, s.slot) }))
        .sort(
          (a, b) =>
            a.score - b.score ||
            capacity.workingDays.indexOf(a.day) -
              capacity.workingDays.indexOf(b.day) ||
            a.slot - b.slot,
        );

      if (candidates.length === 0) {
        unplaced.push(requirement);
        // Carry on rather than abandoning the run: one impossible subject
        // should not cost the school the other 300 periods that do fit.
        return place(index + 1);
      }

      // Only the most promising few are worth revisiting; trying all 35 at
      // every level is what turns this exponential.
      for (const candidate of candidates.slice(0, 6)) {
        take(requirement, candidate.day, candidate.slot);
        placements.push({
          classId: requirement.classId,
          className: requirement.className,
          subjectOfferingId: requirement.subjectOfferingId,
          subjectName: requirement.subjectName,
          teacherId: requirement.teacherId,
          teacherName: requirement.teacherName,
          dayOfWeek: candidate.day,
          slot: candidate.slot,
        });

        if (place(index + 1)) return true;

        placements.pop();
        release(requirement, candidate.day, candidate.slot);
      }

      return false;
    };

    const completed = place(0);
    return { placements, unplaced, completed };
  }
}
