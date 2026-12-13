import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { School } from 'src/platform/schools/schemas/school.schema';
import { Admin } from 'src/admin/schemas/admin.schema';
import { NotificationsService } from 'src/notifications/notifications.service';
import { PermissionsService } from '../permissions/permissions.service';
import { adminsWhoCanRead } from '../notifications/admin-audience';
import { TeacherAbsenceExcuseService } from './teacher-absence-excuse.service';
import {
  countableDay,
  dayLabel,
  schoolDayHasEnded,
  schoolNow,
  weekdayOf,
  worksOn,
} from './teacher-presence.util';
import {
  absenceRateOf,
  byWeekday,
  closedDay,
  DailyEntry,
  daySnapshot,
  pooledRates,
  rateOf,
  rowRates,
} from './attendance-rates.util';
import { currentScope, pickCurrentTerm } from '../terms/current-scope.util';
import { EARLY_LEAVE_ONLY, LeaveRequest } from '../duty/schemas/leave-request.schema';
import { approvedEarlyLeaveKeys, earlyLeaveKey } from './early-leave-approval.util';
import { Teacher } from 'src/teachers/schemas/teacher.schema';
import { CheckInTeacherAttendanceDto } from './dto/check-in-teacher-attendance.dto';
import { SubmitLateReasonDto } from './dto/submit-late-reason.dto';
import {
  ListLateReasonsDto,
  ReviewLateReasonDto,
} from './dto/review-late-reason.dto';
import { CreateManualTeacherAttendanceDto } from './dto/create-manual-teacher-attendance.dto';
import { QueryTeacherAttendanceDto } from './dto/query-teacher-attendance.dto';
import { CheckOutTeacherAttendanceDto } from './dto/check-out-teacher-attendance.dto';
import { SummaryTeacherAttendanceDto } from './dto/summary-teacher-attendance.dto';
import { UpdateTeacherAttendanceDto } from './dto/update-teacher-attendance.dto';
import { TeacherAttendance } from './schemas/teacher-attendance.schema';

import {
  calculateHaversineDistance,
  parseCheckInTime,
  computeLateMinutes,
  computeEarlyLeaveMinutes,
  resolveDaySchedule,
  workingDatesBetween,
  extractClientIp,
} from '../attendance/attendance.utils';
import { normalizeDate } from '../common/utils/calendar-day.util';

// Preserve existing imports from this service for callers and tests.
export * from '../attendance/attendance.utils';

/** How far back a teacher is still asked for the reason of an unexplained lateness. */
export const LATE_REASON_LOOKBACK_DAYS = 7;

/** settings.teacherAbsenceAlertDays as a usable limit; null when off or not a positive whole number. */
export function teacherAbsenceLimitOf(settings: any): number | null {
  const limit = settings?.teacherAbsenceAlertDays;
  return Number.isInteger(limit) && limit >= 1 ? limit : null;
}

import { RemoteLearningService } from '../remote-learning/remote-learning.service';
@Injectable()
export class TeacherAttendanceService {
  private readonly logger = new Logger(TeacherAttendanceService.name);

  constructor(
    @InjectModel(TeacherAttendance.name)
    private readonly teacherAttendanceModel: Model<TeacherAttendance>,
    @InjectModel(Teacher.name)
    private readonly teacherModel: Model<Teacher>,
    @InjectModel(School.name)
    private readonly schoolModel: Model<School>,
    // The model rather than DutyService: this is one read, and injecting the
    // service would make attendance depend on a module that already reads
    // attendance.
    @InjectModel(LeaveRequest.name)
    private readonly leaveRequestModel: Model<LeaveRequest>,
    // Who a lateness is reported to. The owner, managers and supervisors of
    // this school all live on the Admin collection.
    @InjectModel(Admin.name)
    private readonly adminModel: Model<Admin>,
    private readonly notifications: NotificationsService,
    // Read by the monthly summary to mark which absences were explained.
    // Both services live in this module, so this is a plain injection — but
    // the summary never lets a failure here cost it the report.
    private readonly absenceExcuses: TeacherAbsenceExcuseService,
    // Who among the managers may hear about this — the permissions screen
    // decides. Optional so a hand-built service in a unit test still works.
    @Optional() private readonly permissions?: PermissionsService,
    // Remote-learning days let a teacher check in from outside the school.
    @Optional() private readonly remoteLearning?: RemoteLearningService,
  ) {}

  /** "HH:mm" in the school's timezone — what a person would have read on the clock. */
  private clockTime(at: Date, timezone?: string): string {
    try {
      return new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone: timezone || 'UTC',
      }).format(at);
    } catch {
      // An unknown timezone string must not cost the notice.
      return new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone: 'UTC',
      }).format(at);
    }
  }

  /**
   * The owner, managers and supervisors of a school.
   *
   * `exclude` drops whoever caused the event: an admin who records a lateness
   * by hand does not need to be told about it, and a notice they wrote to
   * themselves makes the bell look broken.
   */
  private async schoolAdminIds(schoolId: any, exclude?: any): Promise<string[]> {
    if (!schoolId) return [];

    const admins = await this.adminModel
      .find({
        schoolId: new Types.ObjectId(String(schoolId)),
        role: { $in: ['OWNER', 'MANAGER', 'SUPERVISOR'] },
      })
      .select('_id role jobTitleId')
      .setOptions({ skipTenantScope: true })
      .lean()
      .exec();

    const skip = exclude ? String(exclude) : null;
    const readers = await adminsWhoCanRead(admins as any[], 'teacherAttendance', schoolId, this.permissions);
    return readers.filter((id) => id !== skip);
  }

  /**
   * Tell the school a teacher was late, and ask the teacher why.
   *
   * Both halves matter and neither works alone. A director who sees "20
   * minutes" and nothing else is holding an accusation with no reply; a
   * teacher asked for a reason nobody reads is filling in a form. So the ask
   * goes out at the same moment as the report, and the answer
   * (`submitLateReason`) travels back to the same people.
   *
   * Never throws. A teacher whose check-in succeeded must not be told it
   * failed because a notice could not be written.
   */
  private async announceLateness(
    record: any,
    teacherName: string,
    schoolId: any,
    actorId?: any,
    timezone?: string,
  ): Promise<void> {
    const lateMinutes = Number(record?.lateMinutes ?? 0);
    if (!Number.isFinite(lateMinutes) || lateMinutes <= 0) return;

    const dateLabel = normalizeDate(record.date).toISOString().slice(0, 10);
    const arrivedAt = this.clockTime(record.checkInAt, timezone);
    const payload = {
      attendanceId: String(record._id),
      teacherId: String(record.teacherId),
      teacherName,
      date: dateLabel,
      lateMinutes,
    };

    try {
      const admins = await this.schoolAdminIds(schoolId, actorId);

      await Promise.all([
        ...admins.map((recipientId) =>
          this.notifications.notify({
            recipientId,
            type: 'teacher_late',
            title: `تأخر ${teacherName} عن موعد الحضور`,
            body: `تأخر ${lateMinutes} دقيقة — وصل الساعة ${arrivedAt} بتاريخ ${dateLabel}`,
            data: { ...payload, hasReason: false },
          }),
        ),
        this.notifications.notify({
          recipientId: record.teacherId,
          type: 'late_reason_required',
          title: 'يُرجى بيان سبب التأخير',
          // Dated, not «اليوم»: a teacher who opens the bell the next morning
          // read yesterday's notice as today's and could not find the form.
          body: `سُجّل تأخيرك بتاريخ ${dateLabel} مدة ${lateMinutes} دقيقة. اذكر السبب ليصل إلى إدارة المدرسة.`,
          data: payload,
        }),
      ]);
    } catch (error: any) {
      this.logger.error(
        `Could not announce lateness on ${record._id}: ${error?.message}`,
      );
    }
  }

  /**
   * The lateness this teacher still owes an explanation for, if any.
   *
   * The dialog cannot depend on the check-in response alone: a teacher who
   * dismisses it, whose phone dies, or whose lateness was recorded for them by
   * an administrator would never be asked. This is what the client checks on
   * open, so the question survives all three.
   */
  async pendingLateReason(user: any) {
    const today = normalizeDate(new Date());
    // The last week, newest first, not today alone: a teacher late on Monday
    // who opens the notice on Tuesday found nothing to answer, because on
    // Tuesday she was on time.
    const since = new Date(today.getTime() - LATE_REASON_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);

    const record = await this.teacherAttendanceModel
      .findOne({
        teacherId: new Types.ObjectId(String(user.userId)),
        date: { $gte: since, $lte: today },
        lateMinutes: { $gt: 0 },
        lateReason: null,
      })
      .sort({ date: -1 })
      .lean()
      .exec();

    if (!record) {
      return { status: true, data: { pending: false } };
    }

    return {
      status: true,
      data: {
        pending: true,
        attendanceId: String((record as any)._id),
        date: normalizeDate((record as any).date).toISOString().slice(0, 10),
        isToday: normalizeDate((record as any).date).getTime() === today.getTime(),
        lateMinutes: (record as any).lateMinutes,
        checkInAt: (record as any).checkInAt,
      },
    };
  }

  /**
   * The teacher's own account of a lateness, sent on to the school.
   *
   * Written once: a reason that can be revised after the director has read it
   * is a reason the director cannot rely on. A correction is a conversation,
   * not an edit.
   */
  async submitLateReason(user: any, dto: SubmitLateReasonDto) {
    const date = normalizeDate(dto.date ?? new Date());

    const record = await this.teacherAttendanceModel.findOne({
      teacherId: new Types.ObjectId(String(user.userId)),
      date,
    });

    if (!record) {
      throw new NotFoundException('لا يوجد سجل حضور لك في هذا التاريخ');
    }

    if (!record.lateMinutes || record.lateMinutes <= 0) {
      throw new BadRequestException('لا يوجد تأخير مسجل في هذا اليوم');
    }

    if (record.lateReason) {
      throw new ConflictException('تم إرسال سبب التأخير لهذا اليوم بالفعل');
    }

    const reason = dto.reason.trim();
    record.lateReason = reason;
    record.lateReasonAt = new Date();
    // Waiting on the school from the moment it is written, so it lands in the
    // review list rather than sitting in a field nobody rules on.
    record.lateReasonStatus = 'pending';
    await record.save();

    const dateLabel = date.toISOString().slice(0, 10);
    const teacherName = record.name || 'المعلم';
    const admins = await this.schoolAdminIds(user.schoolId);

    await Promise.all(
      admins.map((recipientId) =>
        this.notifications.notify({
          recipientId,
          type: 'late_reason_submitted',
          title: `سبب تأخير ${teacherName}`,
          body: `${dateLabel} · تأخر ${record.lateMinutes} دقيقة — ${reason}`,
          data: {
            attendanceId: String(record._id),
            teacherId: String(record.teacherId),
            teacherName,
            date: dateLabel,
            lateMinutes: record.lateMinutes,
            reason,
            hasReason: true,
          },
        }),
      ),
    );

    return {
      status: true,
      message: 'تم إرسال سبب التأخير إلى إدارة المدرسة',
      data: {
        attendanceId: String(record._id),
        date: dateLabel,
        lateMinutes: record.lateMinutes,
        lateReason: record.lateReason,
        lateReasonAt: record.lateReasonAt,
      },
    };
  }

  async checkIn(user: any, dto: CheckInTeacherAttendanceDto, req?: any) {
    const school = await this.schoolModel
      .findById(user.schoolId, { settings: 1 })
      .setOptions({ skipTenantScope: true })
      .lean();

    if (!school || !school.settings) {
      throw new BadRequestException('لم يتم العثور على إعدادات المدرسة');
    }

    if (!school.settings.teacherCheckInEnabled) {
      throw new BadRequestException('التسجيل الذاتي غير مفعّل');
    }

    if (
      !school.settings.location ||
      typeof school.settings.location.lat !== 'number' ||
      typeof school.settings.location.lng !== 'number'
    ) {
      throw new BadRequestException('لم يتم تحديد موقع المدرسة بعد');
    }

    const today = normalizeDate(new Date());

    // Check if teacher already checked in today
    const existing = await this.teacherAttendanceModel.findOne({
      teacherId: new Types.ObjectId(user.userId),
      date: today,
    });

    if (existing) {
      // 409, but carrying the existing record so a double tap can show
      // "you checked in at 07:52" without a second round trip. The global
      // exception filter forwards `data` when it is explicitly supplied.
      throw new HttpException(
        {
          status: false,
          message: 'تم تسجيل حضورك اليوم بالفعل',
          data: {
            alreadyCheckedIn: true,
            checkInAt: existing.checkInAt,
            distanceMeters: existing.distanceMeters,
            verification: existing.verification,
          },
        },
        HttpStatus.CONFLICT,
      );
    }

    const distanceMeters = calculateHaversineDistance(
      { lat: dto.lat, lng: dto.lng },
      school.settings.location,
    );
    const radius = school.settings.checkInRadiusMeters || 150;
    const gpsPassed = distanceMeters <= radius;

    const clientIp = extractClientIp(req);
    const networkPassed =
      Array.isArray(school.settings.schoolNetworkIps) &&
      school.settings.schoolNetworkIps.includes(clientIp);

    // On a remote-learning day the teacher teaches from home and checks in from there.
    const remoteDay = !gpsPassed && !networkPassed && this.remoteLearning
      ? await this.remoteLearning.isRemoteDayForTeacher(user.userId, today).catch(() => false)
      : false;
    if (!gpsPassed && !networkPassed && !remoteDay) {
      throw new ForbiddenException(
        `الموقع الشبكي والإحداثيات خارج نطاق المدرسة (المسافة: ${distanceMeters} متر)`,
      );
    }

    const teacher = await this.teacherModel
      .findById(user.userId)
      .setOptions({ skipTenantScope: true });

    if (!teacher) {
      throw new NotFoundException('المعلم غير موجود');
    }

    const checkInAt = new Date();
    const daySchedule = resolveDaySchedule(school.settings, today);

    const attendance = await this.teacherAttendanceModel.create({
      teacherId: new Types.ObjectId(user.userId),
      date: today,
      checkInAt,
      lateMinutes: computeLateMinutes(
        checkInAt,
        daySchedule.startTime,
        school.settings.timezone,
      ),
      expectedWorkMinutes: daySchedule.expectedWorkMinutes,
      isWorkingDay: daySchedule.isWorkingDay,
      method: remoteDay ? 'remote' : 'location',
      coordinates: { lat: dto.lat, lng: dto.lng },
      distanceMeters,
      verification: { gps: gpsPassed, network: networkPassed },
      mockLocationSuspected: dto.mockLocationSuspected ?? false,
      recordedBy: null,
      notes: '',
      name: teacher.name,
    });

    await this.announceLateness(
      attendance,
      teacher.name,
      user.schoolId,
      // Nobody to exclude: the teacher's own copy is the request for a reason,
      // which is a different notice from the one the admins receive.
      null,
      school.settings.timezone,
    );

    return {
      status: true,
      message: 'تم تسجيل حضورك',
      data: {
        checkInAt: attendance.checkInAt,
        lateMinutes: attendance.lateMinutes,
        // What the client opens the "why were you late" dialog on. Sending it
        // with the check-in means the teacher is asked while they are still
        // holding the phone, not at the next poll.
        lateReasonRequired: (attendance.lateMinutes ?? 0) > 0,
        isWorkingDay: attendance.isWorkingDay,
        expectedWorkMinutes: attendance.expectedWorkMinutes,
        distanceMeters: attendance.distanceMeters,
        verification: attendance.verification,
      },
    };
  }

  async createManual(user: any, dto: CreateManualTeacherAttendanceDto) {
    const teacher = await this.teacherModel.findById(dto.teacherId);
    if (!teacher) {
      throw new NotFoundException('المعلم غير موجود');
    }

    const normDate = normalizeDate(dto.date);

    // Attendance is a record of what happened, not a plan. Without this an
    // admin can pre-fill next month and the "who was absent" report silently
    // counts people who have not come to work yet.
    if (normDate.getTime() > normalizeDate(new Date()).getTime()) {
      throw new BadRequestException('لا يمكن تسجيل حضور بتاريخ مستقبلي');
    }

    const existing = await this.teacherAttendanceModel.findOne({
      teacherId: new Types.ObjectId(dto.teacherId),
      date: normDate,
    });

    if (existing) {
      throw new ConflictException('تم تسجيل حضور هذا المعلم لهذا اليوم بالفعل');
    }

    const settings = await this.getSchoolSettings(user.schoolId);
    const checkInAtDate = parseCheckInTime(dto.date, dto.checkInAt, settings?.timezone);
    const daySchedule = resolveDaySchedule(settings, normDate);

    const attendance = await this.teacherAttendanceModel.create({
      teacherId: new Types.ObjectId(dto.teacherId),
      date: normDate,
      checkInAt: checkInAtDate,
      lateMinutes: computeLateMinutes(
        checkInAtDate,
        daySchedule.startTime,
        settings?.timezone,
      ),
      expectedWorkMinutes: daySchedule.expectedWorkMinutes,
      isWorkingDay: daySchedule.isWorkingDay,
      method: 'manual',
      coordinates: null,
      distanceMeters: null,
      verification: { gps: false, network: false },
      mockLocationSuspected: false,
      recordedBy: new Types.ObjectId(user.userId),
      notes: dto.notes || '',
      name: teacher.name,
    });

    // The teacher is asked for a reason here too. A lateness recorded by hand
    // is the same lateness, and the teacher whose name is on it has no other
    // way to answer it.
    await this.announceLateness(
      attendance,
      teacher.name,
      user.schoolId,
      user.userId,
      settings?.timezone,
    );

    return attendance;
  }

  /**
   * Make sure a teacher has an attendance record for a past day.
   *
   * Used when the school agrees a teacher was present on a day the system
   * thought she was absent — a school trip, a phone that would not check
   * in. An existing record is left as it is; otherwise one is written by
   * hand at the time given, or at the day's start so no lateness is invented
   * for a day the school has just vouched for.
   */
  async ensurePresentFor(
    user: any,
    teacherId: string,
    date: string,
    checkInAt?: string,
    note?: string,
  ) {
    const existing = await this.teacherAttendanceModel
      .findOne({ teacherId: new Types.ObjectId(teacherId), date: normalizeDate(date) })
      .select('_id')
      .lean();
    if (existing) return existing;

    const settings = await this.getSchoolSettings(user.schoolId);
    const day = resolveDaySchedule(settings, normalizeDate(date));
    const time = checkInAt || day.startTime || '07:00';

    return this.createManual(user, {
      teacherId,
      date,
      checkInAt: time,
      notes: note ? `من مراجعة عذر الغياب: ${note}` : 'سُجّل من مراجعة عذر الغياب',
    } as CreateManualTeacherAttendanceDto);
  }

  async getMyAttendance(user: any, query: QueryTeacherAttendanceDto) {
    const filter: any = {
      teacherId: new Types.ObjectId(user.userId),
    };

    if (query.dateFrom || query.dateTo) {
      filter.date = {};
      if (query.dateFrom) {
        filter.date.$gte = normalizeDate(query.dateFrom);
      }
      if (query.dateTo) {
        filter.date.$lte = normalizeDate(query.dateTo);
      }
    }

    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.teacherAttendanceModel
        .find(filter)
        .sort({ date: -1, checkInAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.teacherAttendanceModel.countDocuments(filter),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  // ───────────────────────────────────── reviewing a lateness

  /**
   * Latenesses and what the teachers said about them.
   *
   * Four states rather than three: 'missing' is a lateness with no explanation
   * at all, which is a different problem from one awaiting a ruling and the
   * one a director most often wants to chase.
   */
  async listLateReasons(filters: ListLateReasonsDto, page = 1, limit = 20) {
    const filter: any = { lateMinutes: { $gt: 0 } };

    switch (filters.status ?? 'pending') {
      case 'missing':
        filter.lateReason = null;
        break;
      case 'accepted':
      case 'rejected':
        filter.lateReasonStatus = filters.status;
        break;
      default:
        filter.lateReason = { $ne: null };
        filter.lateReasonStatus = 'pending';
    }

    if (filters.teacherId) {
      filter.teacherId = new Types.ObjectId(filters.teacherId);
    }
    if (filters.dateFrom || filters.dateTo) {
      filter.date = {};
      if (filters.dateFrom) filter.date.$gte = normalizeDate(filters.dateFrom);
      if (filters.dateTo) filter.date.$lte = normalizeDate(filters.dateTo);
    }

    const skip = (Math.max(page, 1) - 1) * limit;

    const [rows, total] = await Promise.all([
      this.teacherAttendanceModel
        .find(filter)
        .populate('teacherId', 'name email phoneNumber')
        .sort({ date: -1, lateMinutes: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
        .exec(),
      this.teacherAttendanceModel.countDocuments(filter).exec(),
    ]);

    return {
      status: true,
      data: {
        page,
        limit,
        total,
        items: rows.map((row: any) => ({
          attendanceId: String(row._id),
          teacherId: String(row.teacherId?._id ?? row.teacherId),
          teacherName: row.teacherId?.name ?? row.name ?? '',
          date: new Date(row.date).toISOString().slice(0, 10),
          checkInAt: row.checkInAt,
          lateMinutes: row.lateMinutes,
          lateReason: row.lateReason,
          lateReasonAt: row.lateReasonAt,
          lateReasonStatus: row.lateReasonStatus,
          lateReasonReviewedByName: row.lateReasonReviewedByName,
          lateReasonReviewedAt: row.lateReasonReviewedAt,
          lateReasonReviewNote: row.lateReasonReviewNote,
        })),
      },
    };
  }

  /**
   * Accept or refuse an explanation, and tell the teacher which.
   *
   * The ruling goes back on purpose. A teacher who explained a lateness and
   * heard nothing does not know whether the matter is closed, and stops
   * explaining the next one.
   */
  async reviewLateReason(id: string, user: any, dto: ReviewLateReasonDto) {
    const record = await this.teacherAttendanceModel.findById(id);
    if (!record) throw new NotFoundException('سجل الحضور غير موجود');
    if (!record.lateReason) {
      throw new BadRequestException('لا يوجد سبب تأخير لمراجعته');
    }
    if (record.lateReasonStatus && record.lateReasonStatus !== 'pending') {
      throw new ConflictException('تمت مراجعة هذا السبب بالفعل');
    }

    const note = (dto.note ?? '').trim();
    if (dto.verdict === 'rejected' && !note) {
      throw new BadRequestException('اذكر سبب رفض العذر');
    }

    record.lateReasonStatus = dto.verdict;
    record.lateReasonReviewedBy = new Types.ObjectId(String(user.userId));
    record.lateReasonReviewedByName = user.name ?? '';
    record.lateReasonReviewedAt = new Date();
    record.lateReasonReviewNote = note;
    await record.save();

    const dateLabel = normalizeDate(record.date).toISOString().slice(0, 10);
    const accepted = dto.verdict === 'accepted';

    // Never let a failed notice undo a saved ruling.
    try {
      await this.notifications.notify({
        recipientId: record.teacherId,
        type: 'late_reason_reviewed',
        title: accepted ? 'تم قبول عذر التأخير' : 'لم يُقبل عذر التأخير',
        body: [`تأخير ${dateLabel} · ${record.lateMinutes} دقيقة`, note]
          .filter(Boolean)
          .join(' — '),
        data: {
          attendanceId: String(record._id),
          date: dateLabel,
          lateMinutes: record.lateMinutes,
          lateReasonStatus: record.lateReasonStatus,
          note,
        },
      });
    } catch (error: any) {
      this.logger.error(
        `Could not announce late-reason verdict on ${record._id}: ${error?.message}`,
      );
    }

    return {
      status: true,
      message: accepted ? 'تم قبول العذر' : 'تم رفض العذر',
      data: {
        attendanceId: String(record._id),
        lateReasonStatus: record.lateReasonStatus,
        lateReasonReviewNote: record.lateReasonReviewNote,
        lateReasonReviewedAt: record.lateReasonReviewedAt,
      },
    };
  }

  async findAll(query: QueryTeacherAttendanceDto) {
    const filter: any = {};

    if (query.teacherId) {
      filter.teacherId = new Types.ObjectId(query.teacherId);
    }

    if (query.date) {
      filter.date = normalizeDate(query.date);
    } else if (query.dateFrom || query.dateTo) {
      filter.date = {};
      if (query.dateFrom) {
        filter.date.$gte = normalizeDate(query.dateFrom);
      }
      if (query.dateTo) {
        filter.date.$lte = normalizeDate(query.dateTo);
      }
    }

    if (query.method) {
      filter.method = query.method;
    }

    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.teacherAttendanceModel
        .find(filter)
        .populate('teacherId', 'name email phoneNumber qualification specialization')
        .populate('recordedBy', 'username email name')
        .sort({ date: -1, checkInAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.teacherAttendanceModel.countDocuments(filter),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findAbsent(dateStr?: string, user?: any) {
    const targetDate = normalizeDate(dateStr || new Date());

    /*
     * Nobody is absent on a day the school does not work.
     *
     * This had no notion of a day off, so every Friday it reported every
     * teacher in the school as absent — a number an admin would either learn
     * to ignore or act on wrongly.
     */
    const settings = await this.getSchoolSettings(user?.schoolId);
    const daySchedule = resolveDaySchedule(settings, targetDate);

    if (!daySchedule.isWorkingDay) {
      return {
        date: targetDate,
        isWorkingDay: false,
        // Naming the holiday is the difference between an answer and a
        // shrug: an administrator who sees "إجازة" on a Tuesday wonders
        // whether the schedule is wrong.
        message: daySchedule.holidayName
          ? `هذا اليوم إجازة: ${daySchedule.holidayName}`
          : 'هذا اليوم إجازة رسمية للمدرسة',
        totalAbsent: 0,
        absentTeachers: [],
      };
    }

    const activeTeachers = await this.teacherModel
      .find({ isActive: true })
      .select('name email phoneNumber qualification specialization workDays')
      .lean();

    const presentRecords = await this.teacherAttendanceModel
      .find({ date: targetDate })
      .select('teacherId')
      .lean();

    const presentTeacherIds = new Set(presentRecords.map((r) => r.teacherId.toString()));

    // A teacher who does not work this weekday is not absent from it. Without
    // this a Sunday-and-Monday teacher appeared here every other day.
    const absentTeachers = activeTeachers
      .filter((t: any) => worksOn(t.workDays, targetDate))
      .filter((t) => !presentTeacherIds.has(t._id.toString()))
      .map(({ workDays, ...rest }: any) => rest);

    return {
      date: targetDate,
      isWorkingDay: true,
      totalAbsent: absentTeachers.length,
      absentTeachers,
    };
  }

  /** The settings block, or null. Shared by every path that needs workStartTime. */
  private async getSchoolSettings(schoolId: any): Promise<any | null> {
    if (!schoolId) return null;
    const school = await this.schoolModel
      .findById(schoolId, { settings: 1 })
      .setOptions({ skipTenantScope: true })
      .lean();
    return (school as any)?.settings ?? null;
  }

  /**
   * Minutes between check-in and check-out.
   *
   * Both are real instants, so this needs no timezone handling — unlike
   * lateness, which compares an instant against a wall-clock string.
   */
  private computeWorkMinutes(checkInAt: Date, checkOutAt: Date): number {
    const minutes = Math.round((checkOutAt.getTime() - checkInAt.getTime()) / 60000);
    if (minutes < 0) {
      throw new BadRequestException('وقت الانصراف لا يمكن أن يسبق وقت الحضور');
    }
    return minutes;
  }

  /**
   * Self-service check-out. Mirrors checkIn, and reuses the same radius and
   * network settings — a second checkOutRadius would be a setting nobody
   * would ever set differently.
   */
  async checkOut(user: any, dto: CheckOutTeacherAttendanceDto, req?: any) {
    const settings = await this.getSchoolSettings(user.schoolId);
    if (!settings) {
      throw new BadRequestException('لم يتم العثور على إعدادات المدرسة');
    }
    if (!settings.teacherCheckInEnabled) {
      throw new BadRequestException('التسجيل الذاتي غير مفعّل');
    }
    if (
      !settings.location ||
      typeof settings.location.lat !== 'number' ||
      typeof settings.location.lng !== 'number'
    ) {
      throw new BadRequestException('لم يتم تحديد موقع المدرسة بعد');
    }

    const today = normalizeDate(new Date());
    const record = await this.teacherAttendanceModel.findOne({
      teacherId: new Types.ObjectId(user.userId),
      date: today,
    });

    if (!record) {
      throw new BadRequestException('لا يوجد تسجيل حضور لك اليوم');
    }

    if (record.checkOutAt) {
      // Same shape as the double check-in case: carry the existing data so a
      // second tap can say "you left at 14:05" without another round trip.
      throw new HttpException(
        {
          status: false,
          message: 'تم تسجيل انصرافك اليوم بالفعل',
          data: {
            alreadyCheckedOut: true,
            checkOutAt: record.checkOutAt,
            workMinutes: record.workMinutes,
          },
        },
        HttpStatus.CONFLICT,
      );
    }

    const distanceMeters = calculateHaversineDistance(
      { lat: dto.lat, lng: dto.lng },
      settings.location,
    );
    const radius = settings.checkInRadiusMeters || 150;
    const gpsPassed = distanceMeters <= radius;

    const clientIp = extractClientIp(req);
    const networkPassed =
      Array.isArray(settings.schoolNetworkIps) && settings.schoolNetworkIps.includes(clientIp);
    const remoteDay = !gpsPassed && !networkPassed && this.remoteLearning
      ? await this.remoteLearning.isRemoteDayForTeacher(user.userId, record.date).catch(() => false)
      : false;

    if (!gpsPassed && !networkPassed && !remoteDay) {
      throw new ForbiddenException(
        `الموقع الشبكي والإحداثيات خارج نطاق المدرسة (المسافة: ${distanceMeters} متر)`,
      );
    }

    const checkOutAt = new Date();
    const daySchedule = resolveDaySchedule(settings, record.date);

    record.checkOutAt = checkOutAt;
    record.earlyLeaveMinutes = computeEarlyLeaveMinutes(
      checkOutAt,
      daySchedule.endTime,
      settings.timezone,
    );

    // An approved استئذان does not erase the minutes — the clock is the clock —
    // it records that leaving early was sanctioned. A report that hid the
    // number could not tell a permitted departure from a day that was never
    // measured, and one without the flag makes every approved leave look like
    // a fault.
    // An early leave only: a planned full-day absence on a day she came in
    // anyway does not turn her check-out into a sanctioned early leave.
    await this.applyEarlyLeaveApproval(record);
    record.checkOutMethod = 'location';
    record.checkOutCoordinates = { lat: dto.lat, lng: dto.lng };
    record.checkOutDistanceMeters = distanceMeters;
    record.checkOutVerification = { gps: gpsPassed, network: networkPassed };
    record.checkOutMockLocationSuspected = dto.mockLocationSuspected ?? false;
    record.workMinutes = this.computeWorkMinutes(record.checkInAt, checkOutAt);

    await record.save();

    return {
      status: true,
      message: 'تم تسجيل انصرافك',
      data: {
        checkInAt: record.checkInAt,
        checkOutAt: record.checkOutAt,
        workMinutes: record.workMinutes,
        expectedWorkMinutes: record.expectedWorkMinutes,
        earlyLeaveMinutes: record.earlyLeaveMinutes,
        earlyLeaveApproved: record.earlyLeaveApproved,
        approvedLeaveAt: record.approvedLeaveAt,
        distanceMeters: record.checkOutDistanceMeters,
        verification: record.checkOutVerification,
      },
    };
  }

  /**
   * Sets the record's «بإذن» flag from the leaves: an approved early leave for
   * that day, whenever it was approved. A later approval reaches the record
   * through DutyService's review paths.
   */
  private async applyEarlyLeaveApproval(record: any): Promise<void> {
    const approvedLeave: any = await this.leaveRequestModel
      .findOne({
        teacherId: record.teacherId,
        date: record.date,
        status: 'approved',
        ...EARLY_LEAVE_ONLY,
      })
      .lean()
      .exec();
    record.earlyLeaveApproved = approvedLeave != null;
    record.approvedLeaveAt = approvedLeave?.leaveAt ?? null;
  }

  /**
   * The teacher is back on site from an approved استئذان.
   *
   * Leaving was recorded as a check-out, which closed her day; coming back
   * has to reopen it, or the hours after her return go unrecorded and the
   * monthly report shows her gone from ten o'clock. The check-out she made
   * when leaving is kept on the leave as departedAt, the record is opened
   * again, and she checks out at the end of the day as usual. The school is
   * told, because a supervisor who let a teacher out wants to know she is
   * back in the building. Verified on site the same way as a check-in.
   */
  async returnFromLeave(user: any, dto: CheckOutTeacherAttendanceDto, req?: any) {
    const settings = await this.getSchoolSettings(user.schoolId);
    if (!settings) {
      throw new BadRequestException('لم يتم العثور على إعدادات المدرسة');
    }
    if (!settings.teacherCheckInEnabled) {
      throw new BadRequestException('التسجيل الذاتي غير مفعّل');
    }
    if (
      !settings.location ||
      typeof settings.location.lat !== 'number' ||
      typeof settings.location.lng !== 'number'
    ) {
      throw new BadRequestException('لم يتم تحديد موقع المدرسة بعد');
    }

    const today = normalizeDate(new Date());
    // «تسجيل العودة» is for a استئذان, never a planned full-day absence.
    const leave = await this.leaveRequestModel.findOne({
      teacherId: new Types.ObjectId(String(user.userId)),
      date: today,
      status: 'approved',
      ...EARLY_LEAVE_ONLY,
    });
    if (!leave) {
      throw new BadRequestException('لا يوجد استئذان معتمد لك اليوم');
    }
    if ((leave as any).returnedAt) {
      throw new ConflictException('تم تسجيل عودتك من الاستئذان بالفعل');
    }

    const distanceMeters = calculateHaversineDistance(
      { lat: dto.lat, lng: dto.lng },
      settings.location,
    );
    const gpsPassed = distanceMeters <= (settings.checkInRadiusMeters || 150);
    const networkPassed =
      Array.isArray(settings.schoolNetworkIps) &&
      settings.schoolNetworkIps.includes(extractClientIp(req));
    if (!gpsPassed && !networkPassed) {
      throw new ForbiddenException(
        `الموقع الشبكي والإحداثيات خارج نطاق المدرسة (المسافة: ${distanceMeters} متر)`,
      );
    }

    const returnedAt = new Date();
    const record = await this.teacherAttendanceModel.findOne({
      teacherId: new Types.ObjectId(String(user.userId)),
      date: today,
    });
    if (record?.checkOutAt) {
      (leave as any).departedAt = record.checkOutAt;
      record.checkOutAt = null as any;
      record.checkOutMethod = null as any;
      record.checkOutCoordinates = null as any;
      record.checkOutDistanceMeters = null as any;
      record.checkOutVerification = null as any;
      record.checkOutMockLocationSuspected = false;
      record.workMinutes = null as any;
      record.earlyLeaveMinutes = null as any;
      record.earlyLeaveApproved = false;
      record.approvedLeaveAt = null as any;
      await record.save();
    }

    (leave as any).returnedAt = returnedAt;
    (leave as any).returnDistanceMeters = distanceMeters;
    (leave as any).returnVerification = { gps: gpsPassed, network: networkPassed };
    (leave as any).returnMockLocationSuspected = dto.mockLocationSuspected ?? false;
    await leave.save();

    const teacherName = (leave as any).teacherName || record?.name || 'المعلم';
    const departed = (leave as any).departedAt
      ? this.clockTime((leave as any).departedAt, settings.timezone)
      : leave.leaveAt;
    const back = this.clockTime(returnedAt, settings.timezone);
    try {
      const admins = await this.schoolAdminIds(user.schoolId);
      await Promise.all(
        admins.map((recipientId) =>
          this.notifications.notify({
            recipientId,
            type: 'leave_returned',
            title: `عادت ${teacherName} من الاستئذان`,
            body: `خرجت الساعة ${departed} وعادت الساعة ${back}`,
            data: {
              leaveRequestId: String(leave._id),
              teacherId: String(leave.teacherId),
              teacherName,
              date: today.toISOString().slice(0, 10),
              departedAt: (leave as any).departedAt ?? null,
              returnedAt,
            },
          }),
        ),
      );
    } catch (error: any) {
      this.logger.error(`Could not announce the return from leave ${leave._id}: ${error?.message}`);
    }

    return {
      status: true,
      message: 'تم تسجيل عودتك من الاستئذان',
      data: {
        leaveRequestId: String(leave._id),
        departedAt: (leave as any).departedAt ?? null,
        returnedAt,
        distanceMeters,
        verification: { gps: gpsPassed, network: networkPassed },
      },
    };
  }

  /**
   * Per-teacher totals over a period.
   *
   * Reads the snapshotted lateMinutes / workMinutes rather than recomputing —
   * so the report says what was true on each day, not what today's settings
   * would make of it.
   */
  async getMonthlySummary(
    query: SummaryTeacherAttendanceDto,
    user?: any,
    // The moment "today" is judged against. Only the sweep and tests pass it.
    opts: { now?: Date } = {},
  ) {
    const match: any = {
      date: {
        $gte: normalizeDate(query.dateFrom),
        $lte: normalizeDate(query.dateTo),
      },
    };
    if (query.teacherId) {
      match.teacherId = new Types.ObjectId(query.teacherId);
    }

    const rows = await this.teacherAttendanceModel.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$teacherId',
          daysPresent: { $sum: 1 },
          daysLate: { $sum: { $cond: [{ $gt: ['$lateMinutes', 0] }, 1, 0] } },
          totalLateMinutes: { $sum: { $ifNull: ['$lateMinutes', 0] } },
          daysLeftEarly: { $sum: { $cond: [{ $gt: ['$earlyLeaveMinutes', 0] }, 1, 0] } },
          totalEarlyLeaveMinutes: { $sum: { $ifNull: ['$earlyLeaveMinutes', 0] } },
          // Each early departure, to split «بإذن» from «بدون إذن» against the
          // leaves below. null for the other days, dropped in memory.
          earlyDays: {
            $push: {
              $cond: [
                { $gt: ['$earlyLeaveMinutes', 0] },
                { date: '$date', minutes: '$earlyLeaveMinutes' },
                null,
              ],
            },
          },
          totalWorkMinutes: { $sum: { $ifNull: ['$workMinutes', 0] } },
          // What the school's schedule says those days should have been. Gives
          // totalWorkMinutes something to be read against — on its own it is a
          // number nobody can tell is good or bad.
          totalExpectedWorkMinutes: { $sum: { $ifNull: ['$expectedWorkMinutes', 0] } },
          // Attendance on a day off is real and recorded, but counting it in
          // the same averages as a normal day would distort them.
          daysOnDayOff: {
            $sum: { $cond: [{ $eq: ['$isWorkingDay', false] }, 1, 0] },
          },
          // Only these count against the school's working days. A teacher who
          // came in on a Friday has not thereby covered a Tuesday.
          daysPresentOnWorkingDays: {
            $sum: { $cond: [{ $eq: ['$isWorkingDay', false] }, 0, 1] },
          },
          // The honest count. Treating a missing check-out as zero work time
          // would quietly understate someone's hours and read as fact.
          daysMissingCheckOut: {
            $sum: { $cond: [{ $eq: [{ $ifNull: ['$checkOutAt', null] }, null] }, 1, 0] },
          },
          // null means the school had no workStartTime that day. Counting
          // those separately keeps "not tracked" from looking like "on time".
          daysLatenessNotTracked: {
            $sum: { $cond: [{ $eq: [{ $ifNull: ['$lateMinutes', null] }, null] }, 1, 0] },
          },
          // Same distinction on the way out: a day with no end time configured
          // is not a day somebody left exactly on time.
          daysEarlyLeaveNotTracked: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $ne: [{ $ifNull: ['$checkOutAt', null] }, null] },
                    { $eq: [{ $ifNull: ['$earlyLeaveMinutes', null] }, null] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          fallbackName: { $first: '$name' },
          // Which days, not only how many — needed for a teacher who works
          // fewer days than the school, whose absences are counted against
          // her own days. Dropped from the response before it is returned.
          presentDates: { $addToSet: '$date' },
          // The same for overview.daily: which of those days were late, and
          // on which lateness was not measured. null for the other days,
          // dropped in memory.
          lateDates: {
            $addToSet: { $cond: [{ $gt: ['$lateMinutes', 0] }, '$date', null] },
          },
          untrackedDates: {
            $addToSet: {
              $cond: [{ $eq: [{ $ifNull: ['$lateMinutes', null] }, null] }, '$date', null],
            },
          },
        },
      },
      { $lookup: { from: 'teachers', localField: '_id', foreignField: '_id', as: 'teacher' } },
      // preserveNullAndEmptyArrays, because a deleted teacher must not make
      // their days vanish from the totals — that is silent under-reporting.
      { $unwind: { path: '$teacher', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 0,
          teacherId: '$_id',
          teacherName: { $ifNull: ['$teacher.name', '$fallbackName'] },
          teacherDeleted: { $cond: [{ $ifNull: ['$teacher', false] }, false, true] },
          daysPresent: 1,
          daysLate: 1,
          totalLateMinutes: 1,
          daysLeftEarly: 1,
          totalEarlyLeaveMinutes: 1,
          earlyDays: 1,
          totalWorkMinutes: 1,
          totalExpectedWorkMinutes: 1,
          daysMissingCheckOut: 1,
          daysLatenessNotTracked: 1,
          daysEarlyLeaveNotTracked: 1,
          daysOnDayOff: 1,
          daysPresentOnWorkingDays: 1,
          presentDates: 1,
          lateDates: 1,
          untrackedDates: 1,
        },
      },
      { $sort: { teacherName: 1 } },
    ]);

    /*
     * Absence, which the totals above cannot express.
     *
     * Every figure so far is derived from a record that exists. Absence is the
     * opposite: it is the days with no record at all, and a teacher who never
     * came in all month has no records, so the report did not list them —
     * the one person a monthly review is looking for was the one person
     * missing from it.
     */
    const settings = await this.getSchoolSettings(user?.schoolId);

    /*
     * Today counts once it is over, and the days after it never do.
     *
     * Before this, a report ending today called every teacher absent at 7:30
     * in the morning — she had not checked in yet, so she had "no record" —
     * and a report for the whole term called her absent on days that had not
     * happened. A day joins the period when the school day ends, the same
     * moment the teacher is first asked about it.
     */
    const now = opts.now ?? new Date();
    const clock = schoolNow(settings?.timezone, now);
    const isCountable = countableDay(settings, now);
    const scheduledDates = workingDatesBetween(
      settings,
      normalizeDate(query.dateFrom),
      normalizeDate(query.dateTo),
    );
    const workingDates = scheduledDates.filter((d) => isCountable(dayLabel(d)));
    // Working days dropped above: a record on one of them (today's check-in)
    // must not count against the days that remain.
    const notYetCounted = new Set(
      scheduledDates.filter((d) => !isCountable(dayLabel(d))).map(dayLabel),
    );
    const todayInProgress = notYetCounted.has(clock.label);
    const workingDays = workingDates.length;

    const teacherFilter: any = { isActive: true };
    if (query.teacherId) {
      teacherFilter._id = new Types.ObjectId(query.teacherId);
    }
    const activeTeachers = await this.teacherModel
      .find(teacherFilter)
      .select('name workDays')
      .lean();

    // Only teachers who work fewer days than the school. Everyone else keeps
    // the existing calculation untouched, so this cannot move their numbers.
    const workDaysByTeacher = new Map<string, string[]>(
      (activeTeachers as any[])
        .filter((t) => Array.isArray(t.workDays) && t.workDays.length > 0)
        .map((t) => [String(t._id), t.workDays]),
    );

    const byTeacher = new Map(
      rows.map((row: any) => [String(row.teacherId), row]),
    );

    // A teacher with nothing on file is absent every working day, and belongs
    // in the report as such rather than left out of it.
    for (const teacher of activeTeachers as any[]) {
      const id = String(teacher._id);
      if (byTeacher.has(id)) continue;
      const blank = {
        teacherId: teacher._id,
        teacherName: teacher.name,
        teacherDeleted: false,
        daysPresent: 0,
        daysLate: 0,
        totalLateMinutes: 0,
        daysLeftEarly: 0,
        totalEarlyLeaveMinutes: 0,
        earlyDays: [],
        totalWorkMinutes: 0,
        totalExpectedWorkMinutes: 0,
        daysMissingCheckOut: 0,
        daysLatenessNotTracked: 0,
        daysEarlyLeaveNotTracked: 0,
        daysOnDayOff: 0,
        daysPresentOnWorkingDays: 0,
      };
      rows.push(blank);
      byTeacher.set(id, blank);
    }

    // Which absences the teacher explained and the school accepted.
    //
    // Added BESIDE daysAbsent, never subtracted from it. Three absences with
    // accepted excuses stay three absences, marked as explained — the school
    // asked to receive the explanation, not for the figure to change, and a
    // feature that quietly edits an attendance number is one nobody can
    // audit afterwards.
    let excusedByTeacher = new Map<string, number>();
    let excusedDates = new Map<string, Set<string>>();
    try {
      excusedByTeacher = await this.absenceExcuses.excusedByTeacher(
        normalizeDate(query.dateFrom),
        normalizeDate(query.dateTo),
      );
      excusedDates =
        (await this.absenceExcuses.excusedDatesByTeacher?.(
          normalizeDate(query.dateFrom),
          normalizeDate(query.dateTo),
        )) ?? excusedDates;
    } catch (error: any) {
      // The summary is the point. A failure to read excuses must not cost
      // the school its attendance report.
      this.logger.error(`Could not read absence excuses: ${error?.message}`);
    }

    // «بإذن» is decided from the leaves now, not from the flag stored at
    // check-out: an approval that came after she left counts, and old records
    // need no repair. One query for the period.
    //
    // If the leaves cannot be read, the report still comes back, with the
    // split null — unknown — rather than every departure called «بدون إذن».
    let approvedEarly: Set<string> | null = null;
    try {
      approvedEarly = await approvedEarlyLeaveKeys(
        this.leaveRequestModel,
        normalizeDate(query.dateFrom),
        normalizeDate(query.dateTo),
        query.teacherId ? new Types.ObjectId(query.teacherId) : undefined,
      );
    } catch (error: any) {
      this.logger.error(`Could not read approved early leaves: ${error?.message}`);
    }

    const limit = teacherAbsenceLimitOf(settings);
    const activeIds = new Set((activeTeachers as any[]).map((t) => String(t._id)));
    const labelsOf = (dates: any[] | undefined) =>
      new Set((dates ?? []).filter(Boolean).map((d: any) => dayLabel(new Date(d))));

    // overview.daily, filled from the same sets as the rows below: no query
    // per day, and Σpresent / Σexpected comes out equal to the pooled rate.
    const daily = new Map<string, DailyEntry & { latenessNotTracked: number }>(
      workingDates.map((d) => [
        dayLabel(d),
        {
          date: dayLabel(d),
          expected: 0,
          present: 0,
          late: 0,
          latenessNotTracked: 0,
          absent: 0,
          absentExcused: 0,
          attendanceRate: null,
          absenceRate: null,
          punctualityRate: null,
        },
      ]),
    );
    // Active teachers only: the overview describes the staff the school has.
    const counted: any[] = [];

    for (const row of rows as any[]) {
      const present = labelsOf(row.presentDates);
      // Today's check-in, while today is not yet part of the period.
      const presentNotYetCounted = [...present].filter((k) => notYetCounted.has(k)).length;

      // Never negative: a school that shortened its week mid-period can leave
      // more attended days on file than the current schedule has working days,
      // and "-2 days absent" is a number nobody can act on.
      // Beside daysLeftEarly and totalEarlyLeaveMinutes, never instead of
      // them: the minutes are the clock; these say whether it was allowed.
      Object.assign(row, splitEarlyLeave(row.teacherId, row.earlyDays, approvedEarly));

      row.workingDays = workingDays;
      row.daysAbsent = Math.max(
        0,
        workingDays - Math.max(0, (row.daysPresentOnWorkingDays ?? 0) - presentNotYetCounted),
      );

      // A teacher who works fewer days than the school is measured against
      // her own days: the school days that fall on her weekdays, and of
      // those, the ones with no record.
      const ownDays = workDaysByTeacher.get(String(row.teacherId));
      const expected = ownDays
        ? workingDates.filter((d) => ownDays.includes(weekdayOf(d)))
        : workingDates;
      if (ownDays) {
        row.workingDays = expected.length;
        row.daysAbsent = expected.filter((d) => !present.has(dayLabel(d))).length;
      }
      // Which days, not only how many: «3 days absent» cannot be checked or
      // followed up without them. Each says whether the school accepted an
      // excuse for it.
      const accepted = excusedDates.get(String(row.teacherId)) ?? new Set<string>();
      row.absentDates = expected
        .filter((d) => !present.has(dayLabel(d)))
        .map((d) => ({ date: dayLabel(d), excused: accepted.has(dayLabel(d)) }));

      // Capped at daysAbsent: an excuse filed for a day she turned out to
      // have attended must not make the explained count exceed the absences.
      const excused = excusedByTeacher.get(String(row.teacherId)) ?? 0;
      row.daysAbsentExcused = Math.min(excused, row.daysAbsent);
      row.daysAbsentUnexcused = Math.max(0, row.daysAbsent - row.daysAbsentExcused);

      // Percentages. An accepted excuse does not raise attendanceRate: an
      // excused absence is still an absence (ع is not ح on the student side).
      Object.assign(row, rowRates(row));
      row.overLimit = limit === null ? null : row.daysAbsentUnexcused >= limit;

      if (!row.teacherDeleted && activeIds.has(String(row.teacherId))) {
        counted.push(row);
        const late = labelsOf(row.lateDates);
        const untracked = labelsOf(row.untrackedDates);
        for (const d of expected) {
          const key = dayLabel(d);
          const day = daily.get(key);
          if (!day) continue;
          day.expected += 1;
          if (present.has(key)) {
            day.present += 1;
            if (late.has(key)) day.late += 1;
            if (untracked.has(key)) day.latenessNotTracked += 1;
          } else {
            day.absent += 1;
            if (accepted.has(key)) day.absentExcused += 1;
          }
        }
      }

      delete row.presentDates;
      delete row.lateDates;
      delete row.untrackedDates;
      delete row.earlyDays;
    }

    rows.sort((a: any, b: any) =>
      String(a.teacherName ?? '').localeCompare(String(b.teacherName ?? ''), 'ar'),
    );

    const dailyList = [...daily.values()].map((day) => {
      const attendanceRate = rateOf(day.present, day.expected);
      return {
        ...day,
        attendanceRate,
        absenceRate: absenceRateOf(attendanceRate),
        punctualityRate: rateOf(
          day.present - day.late - day.latenessNotTracked,
          day.present - day.latenessNotTracked,
        ),
      };
    });
    const sum = (key: string) => counted.reduce((n, r) => n + (r[key] ?? 0), 0);
    const overLimitRows =
      limit === null
        ? null
        : counted
            .filter((r) => r.overLimit)
            .sort((a, b) => b.daysAbsentUnexcused - a.daysAbsentUnexcused)
            .map((r) => ({
              teacherId: r.teacherId,
              teacherName: r.teacherName,
              daysAbsentUnexcused: r.daysAbsentUnexcused,
              daysAbsent: r.daysAbsent,
            }));

    const overview = {
      ...pooledRates(counted),
      totalAbsentDays: sum('daysAbsent'),
      totalAbsentExcused: sum('daysAbsentExcused'),
      totalAbsentUnexcused: sum('daysAbsentUnexcused'),
      totalLeftEarlyApproved: approvedEarly ? sum('daysLeftEarlyApproved') : null,
      totalLeftEarlyUnapproved: approvedEarly ? sum('daysLeftEarlyUnapproved') : null,
      totalEarlyLeaveMinutesApproved: approvedEarly ? sum('earlyLeaveMinutesApproved') : null,
      totalEarlyLeaveMinutesUnapproved: approvedEarly ? sum('earlyLeaveMinutesUnapproved') : null,
      perfectAttendanceCount: counted.filter((r) => r.workingDays > 0 && r.daysAbsent === 0)
        .length,
      teacherAbsenceAlertDays: limit,
      overLimitCount: overLimitRows === null ? null : overLimitRows.length,
      overLimit: overLimitRows,
      daily: dailyList.map(({ latenessNotTracked, ...day }) => day),
      byWeekday: byWeekday(dailyList),
    };

    return {
      status: true,
      dateFrom: query.dateFrom,
      dateTo: query.dateTo,
      // What absence is measured against. Without it the column is a number
      // with no denominator — 3 out of 5 reads very differently from 3 out
      // of 22.
      workingDays,
      // True while today is in the period but its school day has not ended:
      // today is left out of workingDays and absence until it does.
      todayInProgress,
      totalTeachers: rows.length,
      overview,
      data: rows,
    };
  }

  /**
   * The school's current term, or null — the window a teacher's own numbers
   * and the absence limit are measured over.
   */
  private async currentTerm(now: Date = new Date()): Promise<any | null> {
    const conn: any = (this.teacherModel as any)?.db;
    const Term = conn?.models?.['Term'];
    if (!Term) return null;
    const scope = await currentScope(conn, now);
    if (!scope.termIds && !scope.termId) return null;
    const ids = scope.termIds ?? [scope.termId];
    const terms: any[] = await Term.find({ _id: { $in: ids } })
      .select('name startDate endDate status order')
      .lean()
      .exec();
    return pickCurrentTerm(terms, now);
  }

  /**
   * «حضوري» — a teacher's own figures, from the same calculation as the
   * school's report. Defaults to the current term up to today.
   */
  async getMyStats(user: any, query: { dateFrom?: string; dateTo?: string }, now = new Date()) {
    const settings = await this.getSchoolSettings(user?.schoolId);
    const today = schoolNow(settings?.timezone, now).date;
    const term = await this.currentTerm(now);

    const DAY = 86_400_000;
    let defaultFrom = new Date(today.getTime() - 29 * DAY);
    let defaultTo = today;
    if (term?.startDate) {
      defaultFrom = normalizeDate(term.startDate);
      const termEnd = term.endDate ? normalizeDate(term.endDate) : today;
      defaultTo = termEnd < today ? termEnd : today;
      if (defaultFrom > defaultTo) defaultFrom = defaultTo;
    }
    const from = query.dateFrom ? normalizeDate(query.dateFrom) : defaultFrom;
    const to = query.dateTo ? normalizeDate(query.dateTo) : defaultTo;
    if (from > to) {
      throw new BadRequestException('تاريخ البداية يجب أن يسبق تاريخ النهاية');
    }
    if ((to.getTime() - from.getTime()) / DAY + 1 > 366) {
      throw new BadRequestException('الفترة لا تتجاوز 366 يومًا');
    }

    const dateFrom = dayLabel(from);
    const dateTo = dayLabel(to);
    const summary = await this.getMonthlySummary(
      { teacherId: String(user.userId), dateFrom, dateTo },
      user,
      { now },
    );
    const row: any = summary.data[0] ?? null;
    const limit = teacherAbsenceLimitOf(settings);

    return {
      status: true,
      message: 'Success',
      data: {
        dateFrom,
        dateTo,
        term: term ? { _id: String(term._id), name: term.name } : null,
        workingDays: row?.workingDays ?? summary.workingDays,
        daysPresent: row?.daysPresent ?? 0,
        daysAbsent: row?.daysAbsent ?? 0,
        daysAbsentExcused: row?.daysAbsentExcused ?? 0,
        daysAbsentUnexcused: row?.daysAbsentUnexcused ?? 0,
        absentDates: row?.absentDates ?? [],
        daysLate: row?.daysLate ?? 0,
        totalLateMinutes: row?.totalLateMinutes ?? 0,
        daysLeftEarly: row?.daysLeftEarly ?? 0,
        // null when the leaves could not be read: unknown, not zero.
        daysLeftEarlyApproved: row ? row.daysLeftEarlyApproved : 0,
        daysLeftEarlyUnapproved: row ? row.daysLeftEarlyUnapproved : 0,
        earlyLeaveMinutesApproved: row ? row.earlyLeaveMinutesApproved : 0,
        earlyLeaveMinutesUnapproved: row ? row.earlyLeaveMinutesUnapproved : 0,
        attendanceRate: row?.attendanceRate ?? null,
        punctualityRate: row?.punctualityRate ?? null,
        teacherAbsenceAlertDays: limit,
        overLimit: row?.overLimit ?? (limit === null ? null : false),
        todayInProgress: summary.todayInProgress,
      },
    };
  }

  /**
   * One school day across all active teachers — «حضر 17 من 20».
   *
   * Before the day ends a teacher with no record is "not in yet", not absent;
   * after it ends she is absent. Uses the same who-is-expected rule as the
   * summary, so the two never disagree about a day.
   */
  async getTodaySnapshot(dateStr: string | undefined, user?: any, now = new Date()) {
    const settings = await this.getSchoolSettings(user?.schoolId);
    const clock = schoolNow(settings?.timezone, now);
    const date = dateStr ? normalizeDate(dateStr) : clock.date;
    const label = dayLabel(date);
    const schedule = resolveDaySchedule(settings, date);
    if (!schedule.isWorkingDay) return closedDay(label);

    const dayEnded =
      label < clock.label ||
      (label === clock.label && schoolDayHasEnded(schedule.endTime, clock.minutes));

    const [teachers, records] = await Promise.all([
      this.teacherModel.find({ isActive: true }).select('_id workDays').lean(),
      this.teacherAttendanceModel
        .find({ date })
        .select('teacherId lateMinutes earlyLeaveMinutes')
        .lean(),
    ]);
    const expected = new Set(
      (teachers as any[]).filter((t) => worksOn(t.workDays, date)).map((t) => String(t._id)),
    );

    const counts = {
      expected: expected.size,
      present: 0,
      late: 0,
      latenessNotTracked: 0,
      leftEarly: 0,
      leftEarlyApproved: 0,
      absentExcused: 0,
    };
    const leftEarlyIds: string[] = [];
    const seen = new Set<string>();
    for (const r of records as any[]) {
      const id = String(r.teacherId);
      // A check-in on her day off is real, but she was not expected.
      if (!expected.has(id) || seen.has(id)) continue;
      seen.add(id);
      counts.present += 1;
      if (r.lateMinutes === null || r.lateMinutes === undefined) counts.latenessNotTracked += 1;
      else if (r.lateMinutes > 0) counts.late += 1;
      if (r.earlyLeaveMinutes > 0) {
        counts.leftEarly += 1;
        leftEarlyIds.push(id);
      }
    }
    if (leftEarlyIds.length > 0) {
      try {
        const approved = await approvedEarlyLeaveKeys(this.leaveRequestModel, date, date);
        counts.leftEarlyApproved = leftEarlyIds.filter((id) => approved.has(earlyLeaveKey(id, date))).length;
      } catch (error: any) {
        // Unknown, not «بدون إذن»: the snapshot still comes back.
        counts.leftEarlyApproved = null;
        this.logger.error(`Could not read approved early leaves: ${error?.message}`);
      }
    }

    if (dayEnded) {
      try {
        const excused = await this.absenceExcuses.excusedDatesByTeacher(date, date);
        for (const id of expected) {
          if (!seen.has(id) && excused.get(id)?.has(label)) counts.absentExcused += 1;
        }
      } catch (error: any) {
        this.logger.error(`Could not read absence excuses: ${error?.message}`);
      }
    }

    return daySnapshot(label, counts, dayEnded);
  }

  /**
   * حد غياب المعلمين: called by the end-of-day sweep right after a teacher is
   * asked about a day. When her unexcused days in the current term reach the
   * school's limit exactly, the admins are told — once, not again on the
   * days after. Never throws: the sweep must go on.
   */
  async alertTeacherAbsenceLimit(
    teacher: { _id: any; name?: string },
    date: Date,
    schoolId: any,
    now: Date = new Date(),
  ): Promise<boolean> {
    try {
      const settings = await this.getSchoolSettings(schoolId);
      const limit = teacherAbsenceLimitOf(settings);
      if (limit === null) return false;

      const term = await this.currentTerm(date);
      if (!term?.startDate) return false;
      const from = normalizeDate(term.startDate);
      if (from > date) return false;

      const summary = await this.getMonthlySummary(
        { teacherId: String(teacher._id), dateFrom: dayLabel(from), dateTo: dayLabel(date) },
        { schoolId },
        { now },
      );
      const row: any = summary.data.find((r: any) => String(r.teacherId) === String(teacher._id));
      const unexcused = row?.daysAbsentUnexcused ?? 0;
      if (unexcused !== limit) return false;

      const teacherName = teacher.name ?? row?.teacherName ?? 'المعلمة';
      const termName = term.name ?? '';
      const data = {
        teacherId: String(teacher._id),
        teacherName,
        unexcusedDays: unexcused,
        limit,
        termName,
        date: dayLabel(date),
      };
      const adminIds = await this.schoolAdminIds(schoolId);
      for (const recipientId of adminIds) {
        await this.notifications.notify({
          recipientId,
          type: 'teacher_absence_limit_reached',
          title: 'تنبيه: بلوغ حد غياب معلمة',
          body: `بلغ غياب ${teacherName} بغير عذر مقبول ${unexcused} أيام${termName ? ` في ${termName}` : ''}، وهو حد الغياب المعتمد للمعلمين.`,
          data,
        });
      }
      return adminIds.length > 0;
    } catch (error: any) {
      this.logger.error(
        `Could not check the absence limit for teacher ${teacher?._id}: ${error?.message}`,
      );
      return false;
    }
  }


  async update(id: string, dto: UpdateTeacherAttendanceDto, user: any) {
    const record = await this.teacherAttendanceModel.findById(id);
    if (!record) {
      throw new NotFoundException('سجل الحضور غير موجود');
    }

    // Every derived figure is measured against the school's hours for that
    // weekday, so the schedule is resolved once and reused below.
    const settings =
      dto.checkInAt !== undefined || dto.checkOutAt !== undefined
        ? await this.getSchoolSettings(user.schoolId)
        : null;
    const daySchedule = settings ? resolveDaySchedule(settings, record.date) : null;

    const checkInAt = dto.checkInAt !== undefined
      ? parseCheckInTime(record.date, dto.checkInAt, settings?.timezone) : record.checkInAt;
    const checkOutAt = dto.checkOutAt !== undefined
      ? parseCheckInTime(record.date, dto.checkOutAt, settings?.timezone) : record.checkOutAt;
    const checkInChanged = checkInAt.getTime() !== record.checkInAt.getTime();
    const checkOutChanged = checkOutAt?.getTime() !== record.checkOutAt?.getTime();

    if (checkInChanged) {
      record.checkInAt = checkInAt;
      record.method = 'manual';
      record.coordinates = null;
      record.distanceMeters = null;
      record.verification = { gps: false, network: false };
      record.mockLocationSuspected = false;

      // Lateness is derived from checkInAt, so correcting the time has to
      // correct the figure with it — otherwise a stale value survives the fix.
      record.lateMinutes = computeLateMinutes(
        record.checkInAt,
        daySchedule?.startTime,
        settings?.timezone,
      );
      record.expectedWorkMinutes = daySchedule?.expectedWorkMinutes ?? null;
      record.isWorkingDay = daySchedule?.isWorkingDay ?? true;

      // Correcting the clock to show the teacher was on time leaves behind an
      // explanation for a lateness that no longer exists — which reads to a
      // director as an admission of something the record denies.
      if (!record.lateMinutes || record.lateMinutes <= 0) {
        record.lateReason = null;
        record.lateReasonAt = null;
      }
    }

    if (checkOutChanged) {
      record.checkOutAt = checkOutAt;
      record.checkOutMethod = 'manual';
      record.checkOutCoordinates = null;
      record.checkOutDistanceMeters = null;
      record.checkOutVerification = { gps: false, network: false };
      record.checkOutMockLocationSuspected = false;
      record.earlyLeaveMinutes = computeEarlyLeaveMinutes(
        record.checkOutAt,
        daySchedule?.endTime,
        settings?.timezone,
      );
      // The flag goes with the minutes, from the leaves as they stand now.
      await this.applyEarlyLeaveApproval(record);
    }

    // Either timestamp moving changes the duration, so this runs after both.
    if ((checkInChanged || checkOutChanged) && record.checkOutAt) {
      record.workMinutes = this.computeWorkMinutes(record.checkInAt, record.checkOutAt);
    }

    if (dto.notes !== undefined) {
      record.notes = dto.notes;
    }

    record.recordedBy = new Types.ObjectId(user.userId);

    await record.save();
    return record;
  }

  async delete(id: string) {
    const record = await this.teacherAttendanceModel.findByIdAndDelete(id);
    if (!record) {
      throw new NotFoundException('سجل الحضور غير موجود');
    }

    return {
      status: true,
      message: 'تم حذف سجل الحضور بنجاح',
    };
  }
}

/**
 * A row's early departures split into «بإذن» and «بدون إذن». The two halves
 * always add up to daysLeftEarly and totalEarlyLeaveMinutes, which come from
 * the same records.
 */
function splitEarlyLeave(teacherId: unknown, earlyDays: any[] | undefined, approved: Set<string> | null) {
  if (!approved) {
    // The leaves could not be read: unknown, never guessed.
    return {
      daysLeftEarlyApproved: null,
      daysLeftEarlyUnapproved: null,
      earlyLeaveMinutesApproved: null,
      earlyLeaveMinutesUnapproved: null,
    };
  }
  const split = {
    daysLeftEarlyApproved: 0,
    daysLeftEarlyUnapproved: 0,
    earlyLeaveMinutesApproved: 0,
    earlyLeaveMinutesUnapproved: 0,
  };
  for (const day of earlyDays ?? []) {
    if (!day) continue;
    const minutes = Number(day.minutes) || 0;
    if (approved.has(earlyLeaveKey(teacherId, day.date))) {
      split.daysLeftEarlyApproved += 1;
      split.earlyLeaveMinutesApproved += minutes;
    } else {
      split.daysLeftEarlyUnapproved += 1;
      split.earlyLeaveMinutesUnapproved += minutes;
    }
  }
  return split;
}
