import { NotFoundException, ForbiddenException } from '@nestjs/common';
import { coversLecture } from '../duty/substitute-access.util';
import { isActivityLecture } from '../subjects/activity.util';
import { validateObjectId } from '../common/utils/object-id.util';
import { AttendanceDeps } from './attendance-rules';

/** The register of one lecture on one day, as the teacher opens it. */
export class AttendanceSheetService {
  constructor(private readonly deps: () => AttendanceDeps) {}

  private get attendanceModel() {
    return this.deps().attendanceModel;
  }

  private get studentModel() {
    return this.deps().studentModel;
  }

  private get lectureModel() {
    return this.deps().lectureModel;
  }

  private get dailyTracking() {
    return this.deps().dailyTracking;
  }

  private get substitutionModel() {
    return this.deps().substitutionModel;
  }

  private get homework() {
    return this.deps().homework;
  }

  private get earlyLeaveModel() {
    return this.deps().earlyLeaveModel;
  }

  /**
   * Everything the attendance screen needs for one lecture, in a single call:
   * the lecture, its class, the full student roster, and who is already marked
   * absent for that date.
   */
  async getLectureSheet(lectureId: string, date: string, user?: any) {
    validateObjectId(lectureId, 'Lecture ID', { showValue: true });

    const lecture = await this.lectureModel
      .findById(lectureId)
      .populate('classId', 'name roomNumber gender')
      .populate({
        path: 'subjectOfferingId',
        populate: [{ path: 'subjectId', select: 'subjectName subjectCode isActivity' }],
      })
      .populate('teacherId', 'name')
      .exec();

    if (!lecture) {
      throw new NotFoundException('المحاضرة غير موجودة');
    }

    if (
      user?.role === 'TEACHER' &&
      String((lecture as any).teacherId?._id ?? (lecture as any).teacherId) !==
        String(user.userId) &&
      // The substitute sent to cover this period today may take its sheet.
      !(await coversLecture(this.substitutionModel, user.userId, lectureId, date))
    ) {
      throw new ForbiddenException('هذه ليست حصتك');
    }

    const classId = (lecture as any).classId?._id ?? (lecture as any).classId;
    const day = new Date(date);

    const [students, absences, leaves] = await Promise.all([
      this.studentModel
        .find({ classId, isActive: true })
        .select('name firstName familyName schoolEmail')
        .sort({ name: 1 })
        .exec(),
      this.attendanceModel.find({ classId, date: day }).select('studentId').exec(),
      this.earlyLeaveModel
        ? this.earlyLeaveModel
            .find({ classId, date: day })
            .select('studentId fromSlot leftAt reason')
            .lean()
            .exec()
        : Promise.resolve([] as any[]),
    ]);

    const absentIds = new Set(absences.map((a) => a.studentId.toString()));
    const leaveByStudent = new Map<string, any>(
      (leaves as any[]).map((l) => [
        String(l.studentId),
        { fromSlot: l.fromSlot, leftAt: l.leftAt, reason: l.reason },
      ]),
    );

    // The behavioural record for the same period, if one has been saved.
    // Injected rather than served from its own endpoint so the screen still
    // answers in one call and the ownership check above covers both.
    const tracking = await this.dailyTracking.forLecture(lectureId, date);
    const quizMaxScore =
      [...tracking.values()].map((row: any) => row.quizMaxScore).find((v) => typeof v === 'number') ?? null;
    const offeringId =
      (lecture as any).subjectOfferingId?._id ?? (lecture as any).subjectOfferingId ?? null;
    const registerLocked = await this.dailyTracking.registerLocked(classId, offeringId);
    const homeworkDue = this.homework
      ? await this.homework.dueOn(classId, offeringId, date).catch(() => [])
      : [];

    return {
      message: 'تم استرجاع كشف الحضور بنجاح',
      data: {
        lecture,
        date,
        // Breakfast, play: nothing to record here. Daily tracking refuses a
        // save on it; the screens say so instead of showing an empty sheet.
        isActivity: isActivityLecture(lecture),
        alreadyRecorded: absences.length > 0,
        // Has anyone saved the behavioural sheet for this period today?
        // Distinct from alreadyRecorded, which only means somebody was
        // marked absent — a period where everyone attended records no
        // absence at all.
        trackingRecorded: tracking.size > 0,
        // What this period's quiz marks are out of; null — no quiz saved.
        quizMaxScore,
        // The annual register for this subject is approved: read only.
        registerLocked,
        // Homework set in an earlier lesson and due in this one; [] when none.
        homeworkDue,
        students: students.map((s: any) => {
          const id = s._id.toString();
          // The server owns the defaults, so web and mobile cannot drift
          // apart about what an unsaved row looks like.
          const { quizMaxScore: _max, ...row }: any = tracking.get(id) ?? {
            participation: true,
            homework: true,
            quiz: null,
            quizScore: null,
          };
          return {
            _id: s._id,
            name: s.name,
            schoolEmail: s.schoolEmail,
            absent: absentIds.has(id),
            // She left school early today (استئذان); null when she did not.
            // From period `fromSlot` on, the client shows her as not in the
            // lesson, and saving the sheet records her that way regardless.
            earlyLeave: leaveByStudent.get(id) ?? null,
            ...row,
          };
        }),
      },
    };
  }
}
