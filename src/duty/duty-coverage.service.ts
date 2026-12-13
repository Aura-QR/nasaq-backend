import { currentScope, currentTermFilter } from '../terms/current-scope.util';
import { resolveDaySchedule } from '../attendance/attendance.utils';
import { dayKeyOrNull } from '../common/utils/calendar-day.util';
import { schoolNow } from '../teacher-attendance/teacher-presence.util';
import {
  COVER_ADMIN_ROLES,
  SubstituteType,
} from './schemas/substitution.schema';
import {
  overloadedCarriers,
  SubstituteLoad,
  weekStart,
} from './cover-load.util';
import {
  DutyCommon,
  DutyDeps,
  WEEKDAY_NAMES,
  dayStart,
  adminName,
} from './duty-common';

/** The cover board: the day's absences, their periods, and suggested substitutes. */
export class DutyCoverageService {
  constructor(
    private readonly deps: () => DutyDeps,
    private readonly common: DutyCommon,
  ) {}

  private get leaveModel() {
    return this.deps().leaveModel;
  }

  private get supervisorModel() {
    return this.deps().supervisorModel;
  }

  private get substitutionModel() {
    return this.deps().substitutionModel;
  }

  private get teacherModel() {
    return this.deps().teacherModel;
  }

  private get lectureModel() {
    return this.deps().lectureModel;
  }

  private get attendanceModel() {
    return this.deps().attendanceModel;
  }

  private get adminModel() {
    return this.deps().adminModel;
  }

  private get staffAttendanceModel() {
    return this.deps().staffAttendanceModel;
  }

  private get staffLeaveModel() {
    return this.deps().staffLeaveModel;
  }

  // ───────────────────────────────────────────────── the cover board
  /**
   * Everything that needs covering today, and who could take it.
   *
   * Picking a substitute by hand means holding the whole timetable in your
   * head: who is off, which of their lectures fall today, and which of the
   * remaining teachers is free in that exact slot. This answers all three, and
   * the suggestions are what turns a twenty-minute puzzle into a tap.
   *
   * A teacher is offered as a substitute only if they are at school today, are
   * not the absent teacher, have no lecture of their own in that slot, and are
   * not already covering something else in it.
   */
  async getCoverage(dateStr: string | undefined, user: any) {
    const settings = await this.common.schoolSettings(user?.schoolId);
    const today = schoolNow(settings?.timezone).date;
    const date = dateStr ? dayStart(dateStr) : today;
    const weekday = WEEKDAY_NAMES[date.getUTCDay()];
    const isFuture = date > today;

    // A weekend or a holiday has no lectures to cover, whatever the
    // timetable's weekday says.
    const daySchedule = resolveDaySchedule(settings, date);
    if (!daySchedule.isWorkingDay) {
      return {
        date: dayKeyOrNull(date),
        dayOfWeek: weekday,
        isWorkingDay: false,
        isFuture,
        message: daySchedule.holidayName
          ? `هذا اليوم إجازة: ${daySchedule.holidayName}`
          : 'هذا اليوم ليس يوم دوام',
        termId: null,
        checkInInUse: false,
        absentTeachers: [],
        onLeave: [],
        plannedAbsences: [],
        supervisors: null,
        stats: { needCover: 0, covered: 0, uncovered: 0 },
        uncovered: [],
        covered: [],
      };
    }

    const scope = await currentScope(this.lectureModel.db, date);
    const termFilter = currentTermFilter(scope);

    const [
      teachers,
      attendance,
      leaves,
      existingCover,
      admins,
      staffAttendance,
      staffLeaves,
      termLoad,
    ]: any[] = await Promise.all([
      this.teacherModel.find({ isActive: { $ne: false } })
        .select('name specialization').lean().exec(),
      this.attendanceModel.find({ date }).select('teacherId').lean().exec(),
      this.leaveModel.find({ date, status: 'approved' }).lean().exec(),
      this.substitutionModel.find({ date }).lean().exec(),
      this.adminModel
        .find({ role: { $in: COVER_ADMIN_ROLES } })
        .select('username fullName role')
        .lean()
        .exec(),
      this.staffAttendanceModel
        .find({ date, role: { $in: COVER_ADMIN_ROLES } })
        .select('staffId')
        .lean()
        .exec(),
      this.staffLeaveModel
        .find({ date, status: 'approved' })
        .select('staffId')
        .lean()
        .exec(),
      // What each possible substitute already carries this term: her own
      // weekly load, and every cover she took on one of the term's lectures.
      // The second query needs the first's ids, so they are chained here
      // rather than waiting on the whole batch.
      this.lectureModel
        .find(termFilter)
        .select('_id teacherId')
        .lean()
        .exec()
        .then(async (termLectures: any[]) => ({
          termLectures,
          termCovers: await this.substitutionModel
            .find({ lectureId: { $in: termLectures.map((l) => l._id) } })
            .select('substituteTeacherId date')
            .lean()
            .exec(),
        })),
    ]);

    // Administrative assistants have no timetable, so every slot looks free;
    // what decides is whether they are in. Same rule as for teachers: once
    // anyone among them has checked in today, only those who did are offered.
    // A staff leave carries a clock time, not a period, so an approved one
    // takes them out for the day rather than guessing which periods it spares.
    const staffPresent = new Set<string>(
      staffAttendance.map((a: any) => String(a.staffId)),
    );
    const staffOnLeave = new Set<string>(
      staffLeaves.map((l: any) => String(l.staffId)),
    );
    const availableAdmins = admins.filter((admin: any) => {
      const id = String(admin._id);
      if (staffOnLeave.has(id)) return false;
      return staffPresent.size === 0 || staffPresent.has(id);
    });

    const presentIds = new Set<string>(
      attendance.map((a: any) => String(a.teacherId)),
    );
    // A استئذان covers part of the day; a planned absence («غياب مسبق»)
    // covers all of it, known ahead — so its lectures are on the board from
    // the day before, when nobody has checked in.
    const leaveByTeacher = new Map<string, any>(
      leaves.filter((l: any) => l.kind !== 'full_day').map((l: any) => [String(l.teacherId), l]),
    );
    const plannedByTeacher = new Map<string, any>(
      leaves.filter((l: any) => l.kind === 'full_day').map((l: any) => [String(l.teacherId), l]),
    );

    // Absent = did not check in. On a day nobody has checked in yet — early
    // morning, or a school not using check-in — that would flag the entire
    // staff, which is noise rather than information.
    const checkInInUse = attendance.length > 0;
    const absentIds = checkInInUse
      ? teachers
          .map((t: any) => String(t._id))
          .filter((id: string) => !presentIds.has(id))
      : [];

    // A teacher who came in after all is here to cover, not to be covered.
    const plannedAway = [...plannedByTeacher.keys()].filter((id) => !presentIds.has(id));
    const needsCoverFrom = new Set<string>([
      ...(absentIds as string[]),
      ...leaveByTeacher.keys(),
      ...plannedAway,
    ]);

    const lectureFilter: any = { dayOfWeek: weekday };
    Object.assign(lectureFilter, termFilter);

    const lectures: any[] = await this.lectureModel
      .find(lectureFilter)
      .populate('classId', 'name roomNumber')
      .populate({ path: 'subjectOfferingId', populate: { path: 'subjectId' } })
      .lean()
      .exec();

    const teacherById = new Map<string, any>(
      teachers.map((t: any) => [String(t._id), t]),
    );
    const coverByLecture = new Map<string, any>(
      existingCover.map((c: any) => [String(c.lectureId), c]),
    );

    // Who is busy in which slot, counting cover already assigned.
    const busyBySlot = new Map<number, Set<string>>();
    for (const lecture of lectures) {
      if (!lecture.teacherId) continue;
      if (!busyBySlot.has(lecture.slot)) busyBySlot.set(lecture.slot, new Set());
      busyBySlot.get(lecture.slot).add(String(lecture.teacherId));
    }
    for (const cover of existingCover) {
      const lecture = lectures.find(
        (l) => String(l._id) === String(cover.lectureId),
      );
      if (!lecture) continue;
      if (!busyBySlot.has(lecture.slot)) busyBySlot.set(lecture.slot, new Set());
      busyBySlot.get(lecture.slot).add(String(cover.substituteTeacherId));
    }

    const loadOf = this.buildLoadCounter({
      date,
      lectures,
      existingCover,
      termLectures: termLoad.termLectures,
      termCovers: termLoad.termCovers,
      busyBySlot,
      // The same people the cover report weighs, so `heavy` matches its
      // `overloaded` for the same covers.
      carrierIds: new Set<string>([
        ...teachers.map((t: any) => String(t._id)),
        ...admins.map((a: any) => String(a._id)),
      ]),
    });

    const uncovered: any[] = [];
    const covered: any[] = [];

    for (const lecture of lectures) {
      const ownerId = lecture.teacherId ? String(lecture.teacherId) : null;
      const leave = ownerId ? leaveByTeacher.get(ownerId) : null;

      // An approved leave from the fourth period does not touch the first
      // three. Without fromSlot the whole day is offered and the manager
      // decides — the school has no per-slot clock to convert a time from.
      const leaveApplies =
        leave != null &&
        (leave.fromSlot == null || lecture.slot >= leave.fromSlot);

      const planned = ownerId ? plannedByTeacher.get(ownerId) : null;
      const ownerPresent = ownerId != null && presentIds.has(ownerId);
      const isAbsent = ownerId != null && absentIds.includes(ownerId);
      const existing = coverByLecture.get(String(lecture._id));

      // A cover already set is always on the board, whatever its teacher's
      // status: set the day before, it must not vanish at 07:00 because
      // nobody has checked in yet. Otherwise a lecture is listed only when
      // its teacher is away: absent, on leave, or on a planned absence she
      // has not turned up for after all.
      const plannedApplies = planned != null && !ownerPresent;
      if (!existing && !isAbsent && !leaveApplies && !plannedApplies) continue;

      const reason = planned
        ? 'planned_absence'
        : isAbsent
          ? 'absent'
          : leaveApplies
            ? 'leave'
            : (existing?.reason ?? 'other');
      const entry = {
        lectureId: String(lecture._id),
        slot: lecture.slot,
        dayOfWeek: lecture.dayOfWeek,
        className: lecture.classId?.name ?? null,
        roomNumber: lecture.classId?.roomNumber ?? null,
        subjectName:
          lecture.subjectOfferingId?.subjectId?.subjectName ?? null,
        subjectId: lecture.subjectOfferingId?.subjectId?._id
          ? String(lecture.subjectOfferingId.subjectId._id)
          : null,
        absentTeacherId: ownerId,
        absentTeacherName: ownerId
          ? (teacherById.get(ownerId)?.name ?? null)
          : null,
        reason,
        leaveAt: leaveApplies ? leave.leaveAt : null,
        leaveRequestId: planned ? String(planned._id) : leaveApplies ? String(leave._id) : null,
        // She has a check-in on that date: «المعلمة حضرت».
        ownerPresent,
      };

      if (existing) {
        covered.push({
          ...entry,
          substitutionId: String(existing._id),
          substituteTeacherId: String(existing.substituteTeacherId),
          substituteTeacherName: existing.substituteTeacherName,
          substituteType: existing.substituteType ?? 'Teacher',
          substituteRole: existing.substituteRole ?? 'TEACHER',
        });
      } else {
        uncovered.push({
          ...entry,
          suggestions: this.suggestSubstitutes({
            teachers,
            admins: availableAdmins,
            busyBySlot,
            loadOf,
            slot: lecture.slot,
            excludeId: ownerId,
            needsCoverFrom,
            presentIds,
            checkInInUse,
            subjectName: entry.subjectName,
          }),
        });
      }
    }

    uncovered.sort((a, b) => a.slot - b.slot);
    covered.sort((a, b) => a.slot - b.slot);

    const supervisors = await this.supervisorModel.findOne({ date }).lean().exec();

    return {
      date: dayKeyOrNull(date),
      dayOfWeek: weekday,
      termId: scope.termId ? String(scope.termId) : null,
      isWorkingDay: true,
      isFuture,
      checkInInUse,
      absentTeachers: absentIds.map((id: string) => ({
        teacherId: id,
        name: teacherById.get(id)?.name ?? null,
      })),
      onLeave: [...leaveByTeacher.values()].map((l: any) => ({
        teacherId: String(l.teacherId),
        name: l.teacherName,
        leaveAt: l.leaveAt,
        fromSlot: l.fromSlot,
        kind: l.kind ?? 'early_leave',
      })),
      plannedAbsences: [...plannedByTeacher.values()].map((l: any) => ({
        teacherId: String(l.teacherId),
        name: teacherById.get(String(l.teacherId))?.name ?? l.teacherName,
        reason: l.reason ?? '',
        leaveRequestId: String(l._id),
        groupId: l.groupId ? String(l.groupId) : null,
        present: presentIds.has(String(l.teacherId)),
      })),
      supervisors: supervisors
        ? {
            teacherIds: (supervisors as any).teacherIds.map(String),
            teacherNames: (supervisors as any).teacherNames,
            notes: (supervisors as any).notes,
          }
        : null,
      stats: {
        needCover: uncovered.length + covered.length,
        covered: covered.length,
        uncovered: uncovered.length,
      },
      uncovered,
      covered,
    };
  }

  /**
   * What each possible substitute already carries, counted once per request.
   *
   * Without it the picker is alphabetical and the same two obliging teachers
   * end up taking everything. Returns a lookup by person and slot; `slot` is
   * null for an administrator, who has no timetable to count.
   */
  private buildLoadCounter(input: {
    date: Date;
    lectures: any[];
    existingCover: any[];
    termLectures: any[];
    termCovers: any[];
    busyBySlot: Map<number, Set<string>>;
    carrierIds: Set<string>;
  }): (id: string, slot: number | null) => SubstituteLoad {
    const tally = (rows: any[], key: (row: any) => any) => {
      const counts = new Map<string, number>();
      for (const row of rows) {
        const id = key(row);
        if (id == null) continue;
        counts.set(String(id), (counts.get(String(id)) ?? 0) + 1);
      }
      return counts;
    };

    // Activity lectures count too: the teacher is still in the room.
    const periodsToday = tally(input.lectures, (l) => l.teacherId);
    const weeklyPeriods = tally(input.termLectures, (l) => l.teacherId);
    const coversToday = tally(input.existingCover, (c) => c.substituteTeacherId);
    const coversThisTerm = tally(input.termCovers, (c) => c.substituteTeacherId);

    const from = weekStart(input.date);
    const to = new Date(from);
    to.setUTCDate(to.getUTCDate() + 7);
    const coversThisWeek = tally(
      input.termCovers.filter((c) => {
        const d = new Date(c.date);
        return d >= from && d < to;
      }),
      (c) => c.substituteTeacherId,
    );

    const heavy = overloadedCarriers(
      [...coversThisTerm].filter(([id]) => input.carrierIds.has(id)),
    );

    const busyIn = (slot: number, id: string) =>
      input.busyBySlot.get(slot)?.has(id) ?? false;

    return (id, slot) => ({
      periodsToday: slot == null ? null : (periodsToday.get(id) ?? 0),
      weeklyPeriods: slot == null ? null : (weeklyPeriods.get(id) ?? 0),
      coversToday: coversToday.get(id) ?? 0,
      coversThisWeek: coversThisWeek.get(id) ?? 0,
      coversThisTerm: coversThisTerm.get(id) ?? 0,
      busyBefore: slot == null ? null : busyIn(slot - 1, id),
      busyAfter: slot == null ? null : busyIn(slot + 1, id),
      heavy: heavy.has(id),
    });
  }

  /**
   * Who can take one slot, best fit first: free teachers (specialists ahead,
   * then the least loaded), then administrative assistants. A teacher is a
   * lesson; an assistant is supervision of the room, so they come after every
   * free teacher.
   */
  private suggestSubstitutes(input: {
    teachers: any[];
    admins: any[];
    busyBySlot: Map<number, Set<string>>;
    loadOf: (id: string, slot: number | null) => SubstituteLoad;
    slot: number;
    excludeId: string | null;
    needsCoverFrom: Set<string>;
    presentIds: Set<string>;
    checkInInUse: boolean;
    subjectName: string | null;
  }) {
    const busy = input.busyBySlot.get(input.slot) ?? new Set<string>();

    const teachers = input.teachers
      .filter((teacher: any) => {
        const id = String(teacher._id);
        if (id === input.excludeId) return false;
        // Somebody off today cannot cover for somebody else off today.
        if (input.needsCoverFrom.has(id)) return false;
        if (input.checkInInUse && !input.presentIds.has(id)) return false;
        return !busy.has(id);
      })
      .map((teacher: any) => {
        // A specialist in the subject is a real cover; anyone else is
        // supervision. Both are offered, the better one first.
        const specialised =
          input.subjectName != null &&
          typeof teacher.specialization === 'string' &&
          teacher.specialization.trim() !== '' &&
          (teacher.specialization.includes(input.subjectName) ||
            input.subjectName.includes(teacher.specialization));

        return {
          teacherId: String(teacher._id),
          name: teacher.name,
          specialization: teacher.specialization ?? null,
          sameSubject: specialised,
          type: 'Teacher' as SubstituteType,
          role: 'TEACHER',
          load: input.loadOf(String(teacher._id), input.slot),
        };
      })
      // The least-loaded fitting teacher first, so cover spreads out instead
      // of landing on whoever is at the top of the alphabet.
      .sort((a, b) => {
        if (a.sameSubject !== b.sameSubject) return a.sameSubject ? -1 : 1;
        return (
          a.load.coversThisWeek - b.load.coversThisWeek ||
          a.load.coversToday - b.load.coversToday ||
          (a.load.periodsToday ?? 0) - (b.load.periodsToday ?? 0) ||
          String(a.name).localeCompare(String(b.name), 'ar')
        );
      });

    const admins = input.admins
      .filter((admin: any) => !busy.has(String(admin._id)))
      .map((admin: any) => ({
        // Same key as a teacher's, so a client posts it back unchanged as
        // substituteTeacherId.
        teacherId: String(admin._id),
        name: adminName(admin),
        specialization: null,
        sameSubject: false,
        type: 'Admin' as SubstituteType,
        role: admin.role,
        // No timetable: own periods and neighbouring slots are null.
        load: input.loadOf(String(admin._id), null),
      }))
      .sort(
        (a, b) =>
          a.load.coversThisWeek - b.load.coversThisWeek ||
          String(a.name).localeCompare(String(b.name), 'ar'),
      );

    return [...teachers, ...admins];
  }
}
