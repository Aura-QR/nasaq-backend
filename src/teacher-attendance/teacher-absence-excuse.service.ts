import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { TeacherAbsenceExcuse } from './schemas/teacher-absence-excuse.schema';
import { TeacherAttendance } from './schemas/teacher-attendance.schema';
import { LeaveRequest } from '../duty/schemas/leave-request.schema';
import { Teacher } from '../teachers/schemas/teacher.schema';
import { School } from '../platform/schools/schemas/school.schema';
import { Admin } from '../admin/schemas/admin.schema';
import { NotificationsService } from '../notifications/notifications.service';
import { PermissionsService } from '../permissions/permissions.service';
import { adminsWhoCanRead } from '../notifications/admin-audience';
import {
  resolveDaySchedule,
  workingDatesBetween,
} from '../attendance/attendance.utils';
import { normalizeDate } from '../common/utils/calendar-day.util';
import { schoolDayHasEnded, schoolNow, worksOn } from './teacher-presence.util';
import {
  ListAbsenceExcusesDto,
  ReviewAbsenceExcuseDto,
  SubmitAbsenceExcuseDto,
} from './dto/absence-excuse.dto';

/**
 * أعذار غياب المعلمين.
 *
 * A teacher who is late can already explain herself; a teacher who missed a
 * whole day could not. The school saw a name on the absence report and had
 * to ask by phone, or not ask at all.
 *
 * Deliberately separate from the attendance calculation. Nothing here is
 * read by `findAbsent` or by the monthly summary's absence count: an excused
 * day is still an absence, marked as excused. The school asked for the
 * conversation, not for the number to change — and a feature that quietly
 * edits attendance figures is one nobody can audit.
 */
@Injectable()
export class TeacherAbsenceExcuseService {
  private readonly logger = new Logger(TeacherAbsenceExcuseService.name);

  constructor(
    @InjectModel(TeacherAbsenceExcuse.name)
    private readonly excuseModel: Model<TeacherAbsenceExcuse>,
    @InjectModel(TeacherAttendance.name)
    private readonly attendanceModel: Model<TeacherAttendance>,
    @InjectModel(Teacher.name)
    private readonly teacherModel: Model<Teacher>,
    @InjectModel(School.name)
    private readonly schoolModel: Model<School>,
    @InjectModel(Admin.name)
    private readonly adminModel: Model<Admin>,
    private readonly notifications: NotificationsService,
    // Who among the managers may hear about this — the permissions screen
    // decides. Optional so a hand-built service in a unit test still works.
    @Optional() private readonly permissions?: PermissionsService,
    // Approved planned absences («غياب مسبق») are excused days too.
    // Optional so a hand-built service in a unit test still works.
    @Optional()
    @InjectModel(LeaveRequest.name)
    private readonly leaveModel?: Model<LeaveRequest>,
  ) {}

  /**
   * teacherId → the days (YYYY-MM-DD) of an approved full-day leave she did
   * not come in on. A day she checked in anyway is a day present, not an
   * excused absence.
   */
  async plannedAbsenceDates(from: Date, to: Date, teacherId?: Types.ObjectId): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    if (!this.leaveModel) return out;
    const range = { $gte: normalizeDate(from), $lte: normalizeDate(to) };
    const leaves: any[] = await this.leaveModel
      .find({ kind: 'full_day', status: 'approved', date: range, ...(teacherId ? { teacherId } : {}) })
      .select('teacherId date')
      .lean()
      .exec();
    if (!leaves.length) return out;
    const present = new Set(
      (
        await this.attendanceModel
          .find({ teacherId: { $in: [...new Set(leaves.map((l) => String(l.teacherId)))].map((id) => new Types.ObjectId(id)) }, date: range })
          .select('teacherId date')
          .lean()
          .exec()
      ).map((r: any) => `${r.teacherId}|${TeacherAbsenceExcuseService.dateLabel(r.date)}`),
    );
    for (const l of leaves) {
      const key = String(l.teacherId);
      const day = TeacherAbsenceExcuseService.dateLabel(l.date);
      if (present.has(`${key}|${day}`)) continue;
      if (!out.has(key)) out.set(key, new Set());
      out.get(key)!.add(day);
    }
    return out;
  }

  /** Everyone at the school who should see a teacher's explanation. */
  private async schoolAdminIds(schoolId: any): Promise<string[]> {
    if (!schoolId) return [];
    const admins = await this.adminModel
      .find({
        schoolId: new Types.ObjectId(String(schoolId)),
        role: { $in: ['OWNER', 'MANAGER', 'SUPERVISOR'] },
      })
      .select('_id role jobTitleId')
      .lean()
      .exec();
    return adminsWhoCanRead(admins as any[], 'teacherAttendance', schoolId, this.permissions);
  }

  private async settingsOf(schoolId: any): Promise<any | null> {
    if (!schoolId) return null;
    const school: any = await this.schoolModel
      .findById(schoolId)
      .select('settings')
      .lean()
      .exec();
    return school?.settings ?? null;
  }

  private static toObjectId(value: unknown): Types.ObjectId | null {
    const raw = String(value ?? '');
    return Types.ObjectId.isValid(raw) ? new Types.ObjectId(raw) : null;
  }

  private static dateLabel(d: Date): string {
    return normalizeDate(d).toISOString().slice(0, 10);
  }

  /**
   * The days this teacher was away and has not explained.
   *
   * Recent rather than today only: somebody off sick for three days answers
   * once, when she is back, and the other two days have to still be there to
   * answer. What is left out matters as much as what is listed, because the
   * first version of this asked every teacher at a school about the national
   * day holiday nobody had entered, and about days she was out on a trip:
   *
   * - days off and school holidays (`workingDatesBetween`);
   * - weekdays this teacher does not work (`Teacher.workDays`);
   * - days before she was hired, or before she ever recorded attendance —
   *   before that, a missing record means "not using the system yet", and
   *   a school switching this on must not hand every teacher two weeks of
   *   history to explain;
   * - today, until the school day has ended. Before then she is not absent,
   *   she is not here yet.
   *
   * A school that does not use teacher check-in gets an empty list: with no
   * check-ins, every teacher reads as absent every day.
   */
  async pendingDays(user: any, days = 14, nowAt: Date = new Date()) {
    const teacherId = TeacherAbsenceExcuseService.toObjectId(user?.userId);
    if (!teacherId) throw new BadRequestException('حساب غير صالح');

    const settings = await this.settingsOf(user?.schoolId);
    if (settings?.teacherCheckInEnabled !== true) {
      return { status: true, message: 'تسجيل حضور المعلمين غير مفعّل في المدرسة', data: [] };
    }

    const now = schoolNow(settings?.timezone, nowAt);
    const today = now.date;

    const [teacher, firstRecord] = await Promise.all([
      this.teacherModel.findById(teacherId).select('hireDate workDays').lean().exec() as any,
      this.attendanceModel
        .findOne({ teacherId })
        .sort({ date: 1 })
        .select('date')
        .lean()
        .exec() as any,
    ]);

    if (!firstRecord) {
      // She has never recorded attendance, so there is no day to call an
      // absence yet.
      return { status: true, message: 'لا توجد أيام غياب', data: [] };
    }

    const from = new Date(today);
    from.setUTCDate(from.getUTCDate() - (days - 1));
    const floors = [from, normalizeDate(firstRecord.date)];
    if (teacher?.hireDate) floors.push(normalizeDate(teacher.hireDate));
    const start = new Date(Math.max(...floors.map((d) => d.getTime())));

    // Today counts only once it is over.
    const todaySchedule = resolveDaySchedule(settings, today);
    const todayEnded = schoolDayHasEnded(todaySchedule.endTime, now.minutes);
    const end = new Date(today);
    if (!todayEnded) end.setUTCDate(end.getUTCDate() - 1);

    if (start > end) {
      return { status: true, message: 'لا توجد أيام غياب', data: [] };
    }

    const workingDays = workingDatesBetween(settings, start, end).filter((d) =>
      worksOn(teacher?.workDays, d),
    );
    if (workingDays.length === 0) {
      return { status: true, message: 'لا توجد أيام غياب', data: [] };
    }

    const [present, explained] = await Promise.all([
      this.attendanceModel
        .find({ teacherId, date: { $gte: start, $lte: end } })
        .select('date')
        .lean()
        .exec(),
      this.excuseModel
        .find({ teacherId, date: { $gte: start, $lte: end } })
        .select('date')
        .lean()
        .exec(),
    ]);

    // A day off agreed ahead («غياب مسبق») has nothing to explain.
    const planned = (await this.plannedAbsenceDates(start, end, teacherId)).get(String(teacherId)) ?? new Set<string>();
    const seen = new Set<string>([
      ...present.map((r: any) => TeacherAbsenceExcuseService.dateLabel(r.date)),
      ...explained.map((r: any) => TeacherAbsenceExcuseService.dateLabel(r.date)),
      ...planned,
    ]);

    const data = workingDays
      .map((d) => TeacherAbsenceExcuseService.dateLabel(d))
      .filter((label) => !seen.has(label))
      // Newest first: the day she is most likely answering for.
      .sort((a, b) => b.localeCompare(a))
      .map((date) => ({ date }));

    return { status: true, message: 'أيام غياب بلا عذر', data };
  }

  /**
   * The teacher's own account of a day she missed.
   *
   * Written once. An explanation a manager has already read and ruled on
   * cannot be quietly rewritten afterwards — the unique index says so too.
   */
  async submit(user: any, dto: SubmitAbsenceExcuseDto) {
    const teacherId = TeacherAbsenceExcuseService.toObjectId(user?.userId);
    if (!teacherId) throw new BadRequestException('حساب غير صالح');

    const date = normalizeDate(dto.date);
    const settings = await this.settingsOf(user?.schoolId);
    // The school's today, not the server's: at 01:00 Riyadh they differ.
    const today = schoolNow(settings?.timezone).date;
    if (date > today) {
      // An excuse is an account of something that happened. A future day has
      // not happened, and leaving before the day is استئذان, which already
      // has its own flow with its own approval.
      throw new BadRequestException(
        'لا يمكن تقديم عذر عن يوم لم يأتِ بعد — استخدم طلب الاستئذان',
      );
    }

    if (workingDatesBetween(settings, date, date).length === 0) {
      throw new BadRequestException('هذا اليوم ليس يوم عمل');
    }

    const teacher: any = await this.teacherModel
      .findById(teacherId)
      .select('name workDays')
      .lean()
      .exec();

    if (!worksOn(teacher?.workDays, date)) {
      throw new BadRequestException('هذا اليوم ليس من أيام عملك');
    }

    const attended = await this.attendanceModel
      .findOne({ teacherId, date })
      .select('_id')
      .lean()
      .exec();
    if (attended) {
      // She was here. If she arrived late, the lateness flow is the one that
      // takes an explanation for that.
      throw new BadRequestException(
        'لديك سجل حضور في هذا اليوم — عذر التأخير هو المناسب هنا',
      );
    }

    const existing = await this.excuseModel
      .findOne({ teacherId, date })
      .select('_id status')
      .lean()
      .exec();
    if (existing) {
      throw new ConflictException('تم إرسال عذر عن هذا اليوم بالفعل');
    }

    const reason = dto.reason.trim();
    const excuse = await this.excuseModel.create({
      teacherId,
      teacherName: teacher?.name ?? '',
      date,
      reason,
      attachment: dto.attachment ?? null,
      submittedAt: new Date(),
      status: 'pending',
    });

    await this.announce(excuse, user?.schoolId);

    return {
      status: true,
      message: 'تم إرسال عذر الغياب إلى إدارة المدرسة',
      data: {
        id: String(excuse._id),
        date: TeacherAbsenceExcuseService.dateLabel(date),
        status: excuse.status,
      },
    };
  }

  /**
   * Tell the school. Never throws: an excuse that was saved must not be
   * reported as failed because a push did not go out.
   */
  private async announce(excuse: any, schoolId: any) {
    try {
      const admins = await this.schoolAdminIds(schoolId);
      const dateLabel = TeacherAbsenceExcuseService.dateLabel(excuse.date);
      const name = excuse.teacherName || 'المعلم';

      await Promise.all(
        admins.map((recipientId) =>
          this.notifications.notify({
            recipientId,
            type: 'teacher_absence_excuse_submitted',
            title: `عذر غياب ${name}`,
            body: `${dateLabel} — ${excuse.reason}`,
            data: {
              excuseId: String(excuse._id),
              teacherId: String(excuse.teacherId),
              teacherName: name,
              date: dateLabel,
              reason: excuse.reason,
              hasAttachment: Boolean(excuse.attachment),
            },
          }),
        ),
      );
    } catch (error: any) {
      this.logger.error(
        `Could not announce absence excuse ${excuse?._id}: ${error?.message}`,
      );
    }
  }

  /** The school's queue, pending by default. */
  async list(filters: ListAbsenceExcusesDto, schoolId?: any) {
    const query: any = { status: filters.status ?? 'pending' };

    if (filters.teacherId) {
      const id = TeacherAbsenceExcuseService.toObjectId(filters.teacherId);
      if (!id) throw new BadRequestException('معرّف المعلم غير صالح');
      query.teacherId = id;
    }

    if (filters.from || filters.to) {
      query.date = {};
      if (filters.from) query.date.$gte = normalizeDate(filters.from);
      if (filters.to) query.date.$lte = normalizeDate(filters.to);
    }

    const rows = await this.excuseModel
      .find(query)
      .sort({ submittedAt: -1 })
      .lean()
      .exec();

    return {
      status: true,
      message: 'تم استرجاع أعذار الغياب',
      data: rows.map((r: any) => ({
        id: String(r._id),
        teacherId: String(r.teacherId),
        teacherName: r.teacherName,
        date: TeacherAbsenceExcuseService.dateLabel(r.date),
        reason: r.reason,
        attachment: r.attachment,
        status: r.status,
        submittedAt: r.submittedAt,
        reviewedByName: r.reviewedByName,
        reviewedAt: r.reviewedAt,
        reviewNote: r.reviewNote,
      })),
    };
  }

  /** Accept or refuse. The teacher is told either way. */
  async review(id: string, user: any, dto: ReviewAbsenceExcuseDto) {
    const excuseId = TeacherAbsenceExcuseService.toObjectId(id);
    if (!excuseId) throw new BadRequestException('معرّف العذر غير صالح');

    const excuse = await this.excuseModel.findById(excuseId);
    if (!excuse) throw new NotFoundException('العذر غير موجود');
    if (excuse.status !== 'pending') {
      throw new ConflictException('تمت مراجعة هذا العذر بالفعل');
    }

    const note = (dto.note ?? '').trim();
    // A refusal with no reason is the one thing a teacher cannot answer.
    if (dto.verdict === 'rejected' && !note) {
      throw new BadRequestException('اذكر سبب رفض العذر');
    }

    excuse.status = dto.verdict;
    excuse.reviewedBy = TeacherAbsenceExcuseService.toObjectId(user?.userId);
    excuse.reviewedByName = user?.name ?? '';
    excuse.reviewedAt = new Date();
    excuse.reviewNote = note;
    await excuse.save();

    const dateLabel = TeacherAbsenceExcuseService.dateLabel(excuse.date);
    const accepted = dto.verdict === 'accepted';

    // Never let a failed notice undo a saved ruling.
    try {
      await this.notifications.notify({
        recipientId: excuse.teacherId,
        type: 'teacher_absence_excuse_reviewed',
        title: accepted ? 'تم قبول عذر الغياب' : 'لم يُقبل عذر الغياب',
        body: [`غياب ${dateLabel}`, note].filter(Boolean).join(' — '),
        data: {
          excuseId: String(excuse._id),
          date: dateLabel,
          status: excuse.status,
          note,
        },
      });
    } catch (error: any) {
      this.logger.error(
        `Could not announce excuse verdict on ${excuse._id}: ${error?.message}`,
      );
    }

    return {
      status: true,
      message: accepted ? 'تم قبول العذر' : 'تم رفض العذر',
      data: {
        id: String(excuse._id),
        status: excuse.status,
        reviewNote: excuse.reviewNote,
        reviewedAt: excuse.reviewedAt,
      },
    };
  }

  /** A pending excuse, or the reason it cannot be acted on. */
  async findPending(id: string) {
    const excuseId = TeacherAbsenceExcuseService.toObjectId(id);
    if (!excuseId) throw new BadRequestException('معرّف العذر غير صالح');

    const excuse = await this.excuseModel.findById(excuseId);
    if (!excuse) throw new NotFoundException('العذر غير موجود');
    if (excuse.status !== 'pending') {
      throw new ConflictException('تمت مراجعة هذا العذر بالفعل');
    }
    return excuse;
  }

  /**
   * Close an excuse by agreeing she was present.
   *
   * Called after the attendance record exists — the controller does both, so
   * neither service has to reach into the other. If this step fails, the
   * attendance is already written and the excuse is still pending; pressing
   * the button again finds the record and only closes the excuse.
   */
  async markPresent(id: string, user: any, note?: string) {
    const excuse = await this.findPending(id);

    excuse.status = 'marked_present';
    excuse.reviewedBy = TeacherAbsenceExcuseService.toObjectId(user?.userId);
    excuse.reviewedByName = user?.name ?? '';
    excuse.reviewedAt = new Date();
    excuse.reviewNote = (note ?? '').trim();
    await excuse.save();

    const dateLabel = TeacherAbsenceExcuseService.dateLabel(excuse.date);
    try {
      await this.notifications.notify({
        recipientId: excuse.teacherId,
        type: 'teacher_absence_excuse_reviewed',
        title: 'سُجِّل حضورك',
        body: [`يوم ${dateLabel} مسجّل حضورًا لا غيابًا`, excuse.reviewNote]
          .filter(Boolean)
          .join(' — '),
        data: {
          excuseId: String(excuse._id),
          date: dateLabel,
          status: excuse.status,
          note: excuse.reviewNote,
        },
      });
    } catch (error: any) {
      this.logger.error(
        `Could not announce marked-present on ${excuse._id}: ${error?.message}`,
      );
    }

    return {
      status: true,
      message: 'سُجِّل حضور المعلم لهذا اليوم وأُغلق العذر',
      data: {
        id: String(excuse._id),
        status: excuse.status,
        date: dateLabel,
        reviewNote: excuse.reviewNote,
        reviewedAt: excuse.reviewedAt,
      },
    };
  }

  /**
   * Excused days for a set of teachers over a range, keyed by teacher id.
   *
   * Read by the monthly summary so an absence can be shown as excused. The
   * absence count itself is untouched: three absences with accepted excuses
   * stay three absences, marked.
   */
  /** teacherId → the days (YYYY-MM-DD) whose absence the school accepted. */
  async excusedDatesByTeacher(from: Date, to: Date): Promise<Map<string, Set<string>>> {
    const rows = await this.excuseModel
      .find({ date: { $gte: normalizeDate(from), $lte: normalizeDate(to) }, status: 'accepted' })
      .select('teacherId date')
      .lean()
      .exec();
    const dates = new Map<string, Set<string>>();
    for (const row of rows as any[]) {
      const key = String(row.teacherId);
      if (!dates.has(key)) dates.set(key, new Set());
      dates.get(key)!.add(normalizeDate(row.date).toISOString().slice(0, 10));
    }
    // An approved planned absence is an excused absence: the same day is
    // counted once whichever way it was excused.
    for (const [key, days] of await this.plannedAbsenceDates(from, to)) {
      if (!dates.has(key)) dates.set(key, new Set());
      for (const day of days) dates.get(key)!.add(day);
    }
    return dates;
  }

  async excusedByTeacher(from: Date, to: Date): Promise<Map<string, number>> {
    const rows = await this.excuseModel
      .find({ date: { $gte: normalizeDate(from), $lte: normalizeDate(to) }, status: 'accepted' })
      .select('teacherId date')
      .lean()
      .exec();

    const counts = new Map<string, number>();
    const excusedDays = new Map<string, Set<string>>();
    for (const row of rows as any[]) {
      const key = String(row.teacherId);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (row.date) {
        if (!excusedDays.has(key)) excusedDays.set(key, new Set());
        excusedDays.get(key)!.add(TeacherAbsenceExcuseService.dateLabel(row.date));
      }
    }
    // Approved planned absences are excused days too — each counted once,
    // not again when an excuse was also accepted for it.
    for (const [key, days] of await this.plannedAbsenceDates(from, to)) {
      const already = excusedDays.get(key) ?? new Set<string>();
      const extra = [...days].filter((d) => !already.has(d)).length;
      if (extra) counts.set(key, (counts.get(key) ?? 0) + extra);
    }
    return counts;
  }
}
