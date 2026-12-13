import { currentScope, currentTermFilter } from '../terms/current-scope.util';
import { BadRequestException } from '@nestjs/common';
import { dayKeyOrNull } from '../common/utils/calendar-day.util';
import {
  COVER_ADMIN_ROLES,
  SubstituteType,
} from './schemas/substitution.schema';
import { isActivityLecture } from '../subjects/activity.util';
import { overloadedCarriers } from './cover-load.util';
import { DutyDeps, WEEKDAY_NAMES, dayStart, adminName } from './duty-common';

/** What a teacher's day holds, and the cover report. */
export class DutyReportsService {
  constructor(private readonly deps: () => DutyDeps) {}

  private get leaveModel() {
    return this.deps().leaveModel;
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

  /**
   * A teacher's actual day: their own lectures plus any cover assigned to them,
   * on one timeline.
   *
   * The cover screen exists, but a teacher has no reason to open it — they
   * open their timetable. A substitution that only lives on its own screen is
   * a substitution nobody sees, so this merges the two and marks which is
   * which.
   */
  async getMyDay(userId: string, dateStr: string | undefined) {
    const date = dayStart(dateStr ?? new Date());
    const weekday = WEEKDAY_NAMES[date.getUTCDay()];

    // The current term of the active year. «Active» alone matched nothing
    // while every term was still upcoming, and then every year's lectures
    // for that weekday came back.
    const lectureFilter: any = {
      teacherId: userId,
      dayOfWeek: weekday,
      ...currentTermFilter(await currentScope(this.lectureModel.db, date)),
    };

    const [own, cover]: any[] = await Promise.all([
      this.lectureModel
        .find(lectureFilter)
        .populate('classId', 'name roomNumber')
        .populate({ path: 'subjectOfferingId', populate: { path: 'subjectId' } })
        .lean()
        .exec(),
      this.substitutionModel
        .find({ date, substituteTeacherId: userId })
        .populate({
          path: 'lectureId',
          populate: [
            { path: 'classId', select: 'name roomNumber' },
            { path: 'subjectOfferingId', populate: { path: 'subjectId' } },
          ],
        })
        .lean()
        .exec(),
    ]);

    const leave = await this.leaveModel
      .findOne({ teacherId: userId, date })
      .lean()
      .exec();

    const approvedLeave =
      leave && (leave as any).status === 'approved' ? (leave as any) : null;

    const ownSlots = own.map((lecture: any) => {
      // A period the teacher is excused from is still on their timetable;
      // showing it without saying so is how somebody turns up for a lesson
      // they were signed off.
      const excused =
        approvedLeave != null &&
        (approvedLeave.fromSlot == null || lecture.slot >= approvedLeave.fromSlot);

      return {
        kind: 'own' as const,
        lectureId: String(lecture._id),
        slot: lecture.slot,
        className: lecture.classId?.name ?? null,
        roomNumber: lecture.classId?.roomNumber ?? null,
        subjectName: lecture.subjectOfferingId?.subjectId?.subjectName ?? null,
        isActivity: isActivityLecture(lecture),
        excusedByLeave: excused,
      };
    });

    const coverSlots = cover
      .filter((row: any) => row.lectureId)
      .map((row: any) => ({
        kind: 'cover' as const,
        substitutionId: String(row._id),
        lectureId: String(row.lectureId._id),
        slot: row.lectureId.slot,
        className: row.lectureId.classId?.name ?? null,
        roomNumber: row.lectureId.classId?.roomNumber ?? null,
        subjectName:
          row.lectureId.subjectOfferingId?.subjectId?.subjectName ?? null,
        coveringFor: row.absentTeacherName || null,
        // A covered breakfast or play period has no register to open.
        isActivity: isActivityLecture(row.lectureId),
        excusedByLeave: false,
      }));

    const slots = [...ownSlots, ...coverSlots].sort((a, b) => a.slot - b.slot);

    return {
      date: dayKeyOrNull(date),
      dayOfWeek: weekday,
      // A full_day leave (planned absence) excuses every period: fromSlot null.
      leave: approvedLeave
        ? {
            leaveAt: approvedLeave.leaveAt,
            fromSlot: approvedLeave.fromSlot,
            status: approvedLeave.status,
            kind: approvedLeave.kind ?? 'early_leave',
          }
        : leave
          ? { leaveAt: (leave as any).leaveAt, status: (leave as any).status, kind: (leave as any).kind ?? 'early_leave' }
          : null,
      stats: {
        own: ownSlots.length,
        cover: coverSlots.length,
        excused: ownSlots.filter((s) => s.excusedByLeave).length,
      },
      slots,
    };
  }

  /**
   * Who has been carrying the cover, over a period.
   *
   * This is the fairness question, and it is the first one asked once cover
   * exists: the same two obliging teachers end up taking everything, nobody
   * notices until they complain, and by then it is a grievance rather than a
   * rota problem. The numbers make it visible while it is still the latter.
   *
   * Counted from substitutions rather than recomputed from timetables, so the
   * report says what actually happened on each day — not what today's
   * timetable would imply about a term that has already been taught.
   */
  async getCoverReport(from: string, to: string) {
    const start = dayStart(from);
    const end = dayStart(to);

    if (end < start) {
      throw new BadRequestException('تاريخ النهاية قبل تاريخ البداية');
    }

    const range = { $gte: start, $lte: end };

    const [substitutions, leaves, attendance, teachers, admins]: any[] =
      await Promise.all([
        this.substitutionModel.find({ date: range }).lean().exec(),
        this.leaveModel.find({ date: range, status: 'approved' }).lean().exec(),
        this.attendanceModel.find({ date: range }).select('teacherId date').lean().exec(),
        this.teacherModel
          .find({ isActive: { $ne: false } })
          .select('name specialization')
          .lean()
          .exec(),
        this.adminModel
          .find({ role: { $in: COVER_ADMIN_ROLES } })
          .select('username fullName role')
          .lean()
          .exec(),
      ]);

    const row = (teacher: any) => ({
      teacherId: String(teacher._id),
      name: teacher.name,
      specialization: teacher.specialization ?? null,
      type: 'Teacher' as SubstituteType,
      role: 'TEACHER',
      covered: 0,
      neededCover: 0,
      approvedLeaves: 0,
      daysPresent: 0,
    });

    const rows = new Map<string, any>(
      teachers.map((t: any) => [String(t._id), row(t)]),
    );
    // Administrators only ever appear for cover they took: they have no
    // timetable to need covering and no teacher attendance or leave.
    for (const admin of admins) {
      rows.set(String(admin._id), {
        ...row({ _id: admin._id, name: adminName(admin) }),
        type: 'Admin' as SubstituteType,
        role: admin.role,
      });
    }

    for (const substitution of substitutions) {
      const cover = rows.get(String(substitution.substituteTeacherId));
      if (cover) cover.covered += 1;

      if (substitution.absentTeacherId) {
        const owner = rows.get(String(substitution.absentTeacherId));
        if (owner) owner.neededCover += 1;
      }
    }

    for (const leave of leaves) {
      const teacher = rows.get(String(leave.teacherId));
      if (teacher) teacher.approvedLeaves += 1;
    }

    // Distinct days, not records: one teacher has at most one attendance row
    // per day, but counting rows would still be the wrong thing to say.
    const presentDays = new Map<string, Set<string>>();
    for (const record of attendance) {
      const id = String(record.teacherId);
      if (!presentDays.has(id)) presentDays.set(id, new Set());
      presentDays.get(id).add(dayKeyOrNull(record.date) ?? '');
    }
    for (const [id, days] of presentDays) {
      const teacher = rows.get(id);
      if (teacher) teacher.daysPresent = days.size;
    }

    const teacherRows = [...rows.values()]
      // Everybody who neither covered nor needed covering is noise on a
      // fairness report.
      .filter((r) => r.covered > 0 || r.neededCover > 0 || r.approvedLeaves > 0)
      .sort((a, b) => b.covered - a.covered || a.name.localeCompare(b.name, 'ar'));

    const totalCovered = substitutions.length;
    const carriers = teacherRows.filter((r) => r.covered > 0);
    const average =
      carriers.length === 0 ? 0 : totalCovered / carriers.length;

    // Same rule as the cover board's `load.heavy`: see overloadedCarriers.
    const heavy = overloadedCarriers(
      carriers.map((r): [string, number] => [r.teacherId, r.covered]),
    );
    const overloaded = carriers
      .filter((r) => heavy.has(r.teacherId))
      .map((r) => ({ teacherId: r.teacherId, name: r.name, covered: r.covered }));

    const byDay = new Map<string, number>();
    for (const substitution of substitutions) {
      const key = dayKeyOrNull(substitution.date) ?? '';
      byDay.set(key, (byDay.get(key) ?? 0) + 1);
    }

    return {
      from: dayKeyOrNull(start),
      to: dayKeyOrNull(end),
      totals: {
        coverAssigned: totalCovered,
        teachersWhoCovered: carriers.length,
        approvedLeaves: leaves.length,
        averagePerCarrier: Math.round(average * 10) / 10,
      },
      overloaded,
      byDay: [...byDay.entries()]
        .map(([date, count]) => ({ date, count }))
        .sort((a, b) => a.date.localeCompare(b.date)),
      teachers: teacherRows,
    };
  }
}
