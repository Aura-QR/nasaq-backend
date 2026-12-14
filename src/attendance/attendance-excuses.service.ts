import {
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import * as mongoose from 'mongoose';
import { PaginationDto } from 'src/pagination/dto/pagination.dto';
import { getPagination } from 'src/pagination/common/paginationUtils';
import {
  ListAbsenceExcusesDto,
  ReviewAbsenceExcuseDto,
  SubmitAbsenceExcuseDto,
} from './dto/absence-excuse.dto';
import { AttendanceRules, AttendanceDeps } from './attendance-rules';
import { todayAtSchool } from '../common/utils/school-date.util';

/** Absence excuses: what a family still owes, sending one, and the school's review. */
export class AttendanceExcusesService {
  constructor(
    private readonly deps: () => AttendanceDeps,
    private readonly rules: AttendanceRules,
  ) {}

  private get attendanceModel() {
    return this.deps().attendanceModel;
  }

  private get studentModel() {
    return this.deps().studentModel;
  }

  private get notifications() {
    return this.deps().notifications;
  }

  private get logger() {
    return this.deps().logger;
  }

  // ───────────────────────────────────────────────── absence excuses
  /**
   * Absences this family has not explained yet.
   *
   * Recent rather than today only: a child off sick for three days is
   * answered once, when somebody finally opens the app, and the other two
   * days must still be there to answer.
   */
  async pendingExcuses(user: any, days = 14) {
    const since = new Date(`${todayAtSchool()}T00:00:00.000Z`);
    since.setUTCDate(since.getUTCDate() - days);

    const rows = await this.attendanceModel
      .find({
        studentId: new mongoose.Types.ObjectId(String(user.userId)),
        date: { $gte: since },
        excuse: null,
      })
      .populate('classId', AttendanceRules.CLASS_FIELDS)
      .sort({ date: -1 })
      .lean()
      .exec();

    return {
      status: true,
      data: {
        pending: rows.length > 0,
        count: rows.length,
        items: rows.map((row: any) => ({
          attendanceId: String(row._id),
          date: new Date(row.date).toISOString().slice(0, 10),
          className: row.classId?.name ?? row.name ?? '',
        })),
      },
    };
  }

  /**
   * The family's answer, sent on to the school.
   *
   * Written once, like the teacher's account of a lateness: an explanation a
   * manager has already read and acted on cannot be quietly rewritten
   * afterwards. A correction is a conversation, not an edit.
   */
  async submitExcuse(user: any, dto: SubmitAbsenceExcuseDto) {
    const record = await this.attendanceModel.findById(dto.attendanceId);
    if (!record) throw new NotFoundException('سجل الغياب غير موجود');

    // The record must be this student's. Without this any signed-in family
    // could explain away another child's absence.
    if (String(record.studentId) !== String(user.userId)) {
      throw new ForbiddenException('هذا السجل ليس لك');
    }

    if (record.excuse) {
      throw new ConflictException('تم إرسال عذر لهذا اليوم بالفعل');
    }

    const reason = dto.reason.trim();
    record.excuse = reason;
    record.excuseAt = new Date();
    record.excuseAttachment = dto.attachment?.trim() || null;
    record.excuseStatus = 'pending';
    await record.save();

    const dateLabel = new Date(record.date).toISOString().slice(0, 10);
    const student = await this.studentModel
      .findById(record.studentId)
      .select('name')
      .lean()
      .exec();
    const studentName = (student as any)?.name ?? 'الطالب/ة';

    // Never let a failed notice undo a submitted excuse — the family would be
    // told to write it again, and would be right to stop bothering.
    try {
      const admins = await this.rules.schoolAdminIds(user.schoolId);
      await Promise.all(
        admins.map((recipientId) =>
          this.notifications.notify({
            recipientId,
            type: 'absence_excuse_submitted',
            title: `عذر غياب: ${studentName}`,
            body: `${dateLabel} — ${reason}${record.excuseAttachment ? ' (مرفق)' : ''}`,
            data: {
              attendanceId: String(record._id),
              studentId: String(record.studentId),
              studentName,
              date: dateLabel,
              reason,
              hasAttachment: Boolean(record.excuseAttachment),
            },
          }),
        ),
      );
    } catch (error: any) {
      this.logger.error(`Could not announce excuse ${record._id}: ${error?.message}`);
    }

    return {
      status: true,
      message: 'تم إرسال العذر إلى إدارة المدرسة',
      data: {
        attendanceId: String(record._id),
        date: dateLabel,
        excuse: record.excuse,
        excuseAt: record.excuseAt,
        excuseAttachment: record.excuseAttachment,
        excuseStatus: record.excuseStatus,
      },
    };
  }

  /**
   * The manager's queue.
   *
   * Defaults to what is waiting: the list exists to be emptied, and opening it
   * on every excuse ever sent buries the three that need a decision today.
   */
  async listExcuses(filters: ListAbsenceExcusesDto, pagination: PaginationDto) {
    const query: any = {};

    /*
     * Four states, not three.
     *
     * 'missing' is an absence nobody explained at all — no excuse was ever
     * sent. It is a different problem from one awaiting a ruling, and it is
     * the one that otherwise cannot be seen anywhere: filtering on an excuse
     * that does not exist returns nothing, so those absences sat outside
     * every screen the school had.
     */
    if (filters.status === 'missing') {
      query.excuse = null;
    } else {
      query.excuse = { $ne: null };
      query.excuseStatus = filters.status ?? 'pending';
    }

    if (filters.classId) {
      query.classId = new mongoose.Types.ObjectId(filters.classId);
    }
    if (filters.from || filters.to) {
      query.date = {};
      if (filters.from) query.date.$gte = new Date(filters.from);
      if (filters.to) query.date.$lte = new Date(filters.to);
    }

    // Count first: the page maths needs the total, and a page number past the
    // end should come back empty rather than as a negative skip.
    const total = await this.attendanceModel.countDocuments(query).exec();
    const { skip, limit, ...meta } = getPagination(
      pagination?.page as any,
      pagination?.limit as any,
      total,
    );

    const rows = await this.attendanceModel
      .find(query)
      .populate('studentId', AttendanceRules.DETAILED_STUDENT_FIELDS)
      .populate('classId', AttendanceRules.CLASS_FIELDS)
      .sort({ excuseAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean()
      .exec();

    return {
      status: true,
      data: {
        ...meta,
        limit,
        total,
        items: rows.map((row: any) => ({
          attendanceId: String(row._id),
          date: new Date(row.date).toISOString().slice(0, 10),
          studentName: row.studentId?.name ?? row.name ?? '',
          className: row.classId?.name ?? '',
          excuse: row.excuse,
          excuseAt: row.excuseAt,
          excuseAttachment: row.excuseAttachment,
          excuseStatus: row.excuseStatus,
          excuseReviewedByName: row.excuseReviewedByName,
          excuseReviewedAt: row.excuseReviewedAt,
          excuseReviewNote: row.excuseReviewNote,
        })),
      },
    };
  }

  /**
   * Accept or refuse an excuse, and tell the family which.
   *
   * The verdict travels back on purpose. A school that collects explanations
   * and answers none teaches families that the form is decoration.
   */
  async reviewExcuse(id: string, user: any, dto: ReviewAbsenceExcuseDto) {
    const record = await this.attendanceModel.findById(id);
    if (!record) throw new NotFoundException('سجل الغياب غير موجود');
    if (!record.excuse) throw new BadRequestException('لا يوجد عذر لمراجعته');
    if (record.excuseStatus && record.excuseStatus !== 'pending') {
      throw new ConflictException('تمت مراجعة هذا العذر بالفعل');
    }

    const note = (dto.note ?? '').trim();
    if (dto.verdict === 'rejected' && !note) {
      throw new BadRequestException('اذكر سبب رفض العذر');
    }

    record.excuseStatus = dto.verdict;
    record.excuseReviewedBy = new mongoose.Types.ObjectId(String(user.userId));
    record.excuseReviewedByName = user.name ?? '';
    record.excuseReviewedAt = new Date();
    record.excuseReviewNote = note;
    await record.save();

    const dateLabel = new Date(record.date).toISOString().slice(0, 10);
    const accepted = dto.verdict === 'accepted';

    try {
      await this.notifications.notify({
        recipientId: record.studentId,
        type: 'absence_excuse_reviewed',
        title: accepted ? 'تم قبول عذر الغياب' : 'لم يُقبل عذر الغياب',
        body: [
          `غياب ${dateLabel}`,
          note || (accepted ? 'شاكرين لكم تعاونكم 🌷' : null),
        ]
          .filter(Boolean)
          .join(' — '),
        data: {
          attendanceId: String(record._id),
          date: dateLabel,
          excuseStatus: record.excuseStatus,
          note,
        },
      });
    } catch (error: any) {
      this.logger.error(`Could not announce verdict on ${record._id}: ${error?.message}`);
    }

    return {
      status: true,
      message: accepted ? 'تم قبول العذر' : 'تم رفض العذر',
      data: {
        attendanceId: String(record._id),
        excuseStatus: record.excuseStatus,
        excuseReviewNote: record.excuseReviewNote,
        excuseReviewedAt: record.excuseReviewedAt,
      },
    };
  }
}
