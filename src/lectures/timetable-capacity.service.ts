import * as mongoose from 'mongoose';
import { TimetableDeps } from './timetable-dependencies';
import {
  TimetableCapacity,
  TimetableClass,
  TimetableId,
  TimetableOperations,
} from './timetable-types';

export class TimetableCapacityService {
  constructor(
    private readonly deps: () => TimetableDeps,
    private readonly ops: TimetableOperations,
  ) {}
  private get schoolModel() {
    return this.deps().schoolModel;
  }
  private get stageModel() {
    return this.deps().stageModel;
  }
  private get classModel() {
    return this.deps().classModel;
  }
  private get gradeLevelModel() {
    return this.deps().gradeLevelModel;
  }

  /**
   * How many teaching slots a week holds, per class.
   *
   * An empty `workSchedule` means the school never configured one. Rather than
   * refuse, fall back to a five-day week — the same "assume every day works"
   * stance the attendance code already takes for an unconfigured school.
   */
  async getCapacity(schoolId: TimetableId, stageId?: TimetableId) {
    const school = await this.schoolModel
      .findById(schoolId)
      .select('settings.workSchedule settings.periodsPerDay')
      .lean()
      .exec();

    // A stage may run a day of its own — a kindergarten's fourteen half-hour
    // periods against a primary's eight. Absent, or null, means this stage
    // follows the school, which is every stage that existed before this.
    const stage = stageId
      ? await this.stageModel
          .findById(stageId)
          .select('periodsPerDay')
          .lean()
          .exec()
      : null;

    const schedule = school?.settings?.workSchedule ?? [];
    const periodsPerDay =
      stage?.periodsPerDay ?? school?.settings?.periodsPerDay ?? 7;

    const workingDays =
      schedule.length > 0
        ? schedule.filter((d) => d?.isWorkingDay !== false).map((d) => d.day)
        : ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'];

    // A day may run fewer periods than the rest of the week. Multiplying one
    // number by the day count would either waste the long days or schedule
    // lessons into periods the short day does not have.
    // A day may run fewer periods than the rest of the week, and a stage may
    // run a different day entirely. When a stage sets its own number, the
    // school's per-day overrides are scaled rather than applied raw: a six-of-
    // eight Thursday is three quarters of a day, and three quarters of a
    // fourteen-period kindergarten day is ten and a half, floored to ten.
    // Applying the raw 6 would have given the kindergarten a Thursday shorter
    // than its own morning meeting schedule allows.
    const periodsByDay: Record<string, number> = {};
    const schoolPeriodsPerDay = school?.settings?.periodsPerDay ?? 7;
    for (const day of workingDays) {
      const row = schedule.find((d) => d?.day === day);
      const dayOverride = row?.periodsPerDay ?? null;

      if (dayOverride === null) {
        periodsByDay[day] = periodsPerDay;
      } else if (!stage?.periodsPerDay || schoolPeriodsPerDay <= 0) {
        periodsByDay[day] = dayOverride;
      } else {
        periodsByDay[day] = Math.max(
          1,
          Math.min(
            periodsPerDay,
            Math.floor((dayOverride / schoolPeriodsPerDay) * periodsPerDay),
          ),
        );
      }
    }

    const slotsPerWeek = workingDays.reduce(
      (sum: number, day: string) => sum + periodsByDay[day],
      0,
    );

    return {
      workingDays,
      periodsPerDay,
      periodsByDay,
      // The longest day — a slot number can never exceed this anywhere.
      maxPeriodsPerDay: Math.max(periodsPerDay, ...Object.values(periodsByDay)),
      slotsPerWeek,
      uniformWeek: new Set(Object.values(periodsByDay)).size <= 1,
      scheduleConfigured: schedule.length > 0,
    };
  }

  /**
   * The capacity that applies to each of these classes, keyed by class id.
   *
   * Classes in one generation run can belong to different stages, and a
   * kindergarten's day is not a primary's. Resolving one capacity for the
   * whole school — which is what happened before — either capped the
   * kindergarten at the primary's eight periods or handed the primary the
   * kindergarten's fourteen.
   *
   * One capacity is loaded per distinct stage, not per class, so a fifteen
   * class school still makes three or four lookups.
   */
  async getCapacityByClass(schoolId: TimetableId, classIds: string[]) {
    const unique = [...new Set(classIds.map(String))];

    // An id that will not cast can match no document, so it is dropped from
    // the query rather than thrown from it. A single malformed id must not
    // take down a generation run for the whole school; the class simply
    // falls through to the school's own capacity below.
    const oids = (ids: string[]) =>
      ids
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .map((id) => new mongoose.Types.ObjectId(id));

    const classQueryIds = oids(unique);
    const classes = classQueryIds.length
      ? await this.classModel
          .find({ _id: { $in: classQueryIds } })
          .select('gradeLevelId')
          .lean<TimetableClass[]>()
          .exec()
      : [];

    const gradeLevelIds = [
      ...new Set(
        classes
          .map((c) => c.gradeLevelId && String(c.gradeLevelId))
          .filter(Boolean),
      ),
    ];

    const gradeLevelQueryIds = oids(gradeLevelIds as string[]);
    const gradeLevels = gradeLevelQueryIds.length
      ? await this.gradeLevelModel
          .find({ _id: { $in: gradeLevelQueryIds } })
          .select('stageId')
          .lean<{ _id: TimetableId; stageId?: TimetableId }[]>()
          .exec()
      : [];

    const stageByGradeLevel = new Map(
      gradeLevels.map((g) => [String(g._id), g.stageId && String(g.stageId)]),
    );

    // One lookup per stage, and one for "no stage at all", which is the
    // school's own capacity and also the fallback for a class whose grade
    // level or stage has been deleted.
    const stageIds = [
      ...new Set([...stageByGradeLevel.values()].filter(Boolean)),
    ];
    const capacities = new Map<string, TimetableCapacity>();
    capacities.set('', await this.ops.getCapacity(schoolId));
    for (const stageId of stageIds) {
      capacities.set(stageId, await this.ops.getCapacity(schoolId, stageId));
    }

    const byClass = new Map<string, TimetableCapacity>();
    for (const cls of classes) {
      const stageId = stageByGradeLevel.get(String(cls.gradeLevelId)) ?? '';
      byClass.set(
        String(cls._id),
        capacities.get(stageId) ?? capacities.get(''),
      );
    }
    // A class id that matched no document still needs an answer rather than
    // an undefined the solver would read as a zero-length day.
    for (const id of unique) {
      if (!byClass.has(id)) byClass.set(id, capacities.get(''));
    }

    return { byClass, school: capacities.get('') };
  }
}
