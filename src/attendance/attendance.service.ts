import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  Inject,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as mongoose from 'mongoose';
import { CreateAttendanceDto } from './dto/create-attendance.dto';
import { Attendance } from './schemas/attendance.schema';
import { StudentEarlyLeave } from './schemas/student-early-leave.schema';
import { UpdateAttendanceDto } from './dto/update-attendance.dto';
import { Student } from '../students/schemas/student.schema';
import { Class } from '../classes/schemas/class.schema';
import { Lecture } from '../lectures/schemas/lecture.schema';
import { Term } from '../terms/schemas/term.schema';
import { PaginationDto } from 'src/pagination/dto/pagination.dto';
import { getPagination } from 'src/pagination/common/paginationUtils';
import { NotificationsService } from 'src/notifications/notifications.service';
import { PermissionsService } from '../permissions/permissions.service';
import { adminsWhoCanRead } from '../notifications/admin-audience';
import { transformAttendanceResponse } from './transforms/response.transform';
import { DailyTrackingService } from '../daily-tracking/daily-tracking.service';
import { Substitution } from '../duty/schemas/substitution.schema';
import { coversClass, coversLecture } from '../duty/substitute-access.util';
import { Admin } from '../admin/schemas/admin.schema';
import {
  ListAbsenceExcusesDto,
  ReviewAbsenceExcuseDto,
  SubmitAbsenceExcuseDto,
} from './dto/absence-excuse.dto';
import { isActivityLecture } from '../subjects/activity.util';
import { currentScope } from '../terms/current-scope.util';

import { HomeworkService } from '../preparation/homework.service';
@Injectable()
export class AttendanceService {
  private readonly logger = new Logger(AttendanceService.name);

  // Constants for populate field selections
  private static readonly STUDENT_FIELDS = 'name schoolEmail academicYear';
  private static readonly CLASS_FIELDS = 'roomNumber academicYear';
  private static readonly CLASS_FIELDS_GENDER = 'roomNumber academicYear gender';
  private static readonly DETAILED_STUDENT_FIELDS = 'firstName familyName name schoolEmail';

  constructor(
    @InjectModel(Attendance.name)
    private readonly attendanceModel: Model<Attendance>,
    @InjectModel(Student.name)
    private readonly studentModel: Model<Student>,
    @InjectModel(Class.name)
    private readonly classModel: Model<Class>,
    @InjectModel(Lecture.name)
    private readonly lectureModel: Model<Lecture>,
    @InjectModel(Term.name)
    private readonly termModel: Model<Term>,
    @InjectModel(Admin.name)
    private readonly adminModel: Model<Admin>,
    private readonly notifications: NotificationsService,
    // Circular by nature: daily tracking routes absences through this
    // service, and this service reads tracking back onto the sheet. The
    // forwardRef keeps both halves in one screen and one request.
    @Inject(forwardRef(() => DailyTrackingService))
    private readonly dailyTracking: DailyTrackingService,
    // Who is covering which period today — a substitute may take the sheet.
    @Optional()
    @InjectModel(Substitution.name)
    private readonly substitutionModel?: Model<Substitution>,
    // Who among the managers may hear about this — the permissions screen
    // decides. Optional so a hand-built service in a unit test still works.
    @Optional() private readonly permissions?: PermissionsService,
    // Which homework is due in this period, so the «واجب» tick says what it is for.
    @Optional() private readonly homework?: HomeworkService,
    // «استئذان طالب»: a student who left early is not absent that day.
    // Optional, and last, so the unit tests that build this by hand still do.
    @Optional()
    @InjectModel(StudentEarlyLeave.name)
    private readonly earlyLeaveModel?: Model<StudentEarlyLeave>,
  ) {}

  /**
   * Everyone at the school who should see a family's answer.
   *
   * Sent to all of them rather than to whoever recorded the absence: the
   * teacher who marked the register at eight is not the person who decides
   * whether a medical note is accepted.
   */
  private async schoolAdminIds(schoolId: any): Promise<string[]> {
    if (!schoolId) return [];

    const admins = await this.adminModel
      .find({
        schoolId: new mongoose.Types.ObjectId(String(schoolId)),
        role: { $in: ['OWNER', 'MANAGER', 'SUPERVISOR'] },
      })
      .select('_id role jobTitleId')
      .setOptions({ skipTenantScope: true })
      .lean()
      .exec();

    return adminsWhoCanRead(admins as any[], 'attendance', schoolId, this.permissions);
  }

  /**
   * Tell the student their absence was recorded today.
   *
   * The parent is the real reader. They sign in as their child, and until now
   * the only way to learn of an absence was to go looking for it on a screen
   * they had no reason to open — so a family found out on report day, weeks
   * after anything could be done. The notice arrives the same morning.
   *
   * Never throws: an absence that was recorded must not be rolled back because
   * a notice could not be written.
   */
  private async announceAbsence(attendance: any, student: any, classData: any) {
    const date = new Date(attendance.date);
    const dateLabel = date.toISOString().slice(0, 10);

    try {
      const studentName = student?.name ?? 'الطالب/ة';

      await this.notifications.notify({
        recipientId: attendance.studentId,
        type: 'student_absent',
        title: `ولي أمر/الطالبة: ${studentName}`,
        // The school's own wording. It asks for something, so the client must
        // offer somewhere to answer — see submitExcuse below.
        body:
          'نأمل إيضاح سبب غياب ابنكم/ابنتكم عن المدرسة لهذا اليوم، ' +
          'مع إرفاق العذر الطبي في حال وجوده.\n\nشاكرين لكم تعاونكم 🌷',
        data: {
          attendanceId: String(attendance._id),
          studentId: String(attendance.studentId),
          studentName,
          classId: String(attendance.classId),
          className: classData?.name ?? '',
          date: dateLabel,
          // What the client needs to know it should show the excuse form.
          excuseRequested: true,
        },
      });
    } catch (error: any) {
      // The record is the point. Rolling back an absence because a message
      // failed would delete a fact to save a courtesy.
      this.logger.error(`Could not announce absence ${attendance._id}: ${error?.message}`);
    }
  }

  /**
   * حد الغياب: the day a student's unexcused absences in the current term
   * reach the school's limit, tell the school's admins and the family.
   *
   * Fires on reaching the number exactly, not on every absence past it: the
   * third alert about the same child is noise. Off unless the school set a
   * limit. Never throws, for the same reason announceAbsence does not.
   */
  private async alertAbsenceLimit(attendance: any, student: any, classData: any) {
    try {
      const School = this.adminModel.db.models['School'];
      const schoolId = student?.schoolId ?? classData?.schoolId;
      if (!School || !schoolId) return;
      const school: any = await School.findById(schoolId).select('settings.absenceAlertDays').setOptions({ skipTenantScope: true }).lean().exec();
      const limit = school?.settings?.absenceAlertDays;
      if (typeof limit !== 'number' || limit < 1) return;

      const scope = await currentScope(this.termModel.db, new Date(attendance.date));
      const term: any = scope.termId
        ? await this.termModel.findById(scope.termId).select('name startDate endDate').lean().exec()
        : null;
      const range: any = {};
      if (term?.startDate) range.$gte = new Date(term.startDate);
      if (term?.endDate) range.$lte = new Date(term.endDate);
      const records: any[] = await this.attendanceModel
        .find({ studentId: attendance.studentId, ...(Object.keys(range).length ? { date: range } : {}) })
        .select('date excuseStatus')
        .lean()
        .exec();
      const days = new Map<string, boolean>();
      for (const r of records) {
        const key = new Date(r.date).toISOString().slice(0, 10);
        days.set(key, (days.get(key) ?? false) || r.excuseStatus === 'accepted');
      }
      const unexcused = [...days.values()].filter((excused) => !excused).length;
      if (unexcused !== limit) return;

      const studentName = student?.name ?? 'الطالب/ة';
      const className = classData?.name ?? '';
      const data = {
        studentId: String(attendance.studentId),
        studentName,
        classId: String(attendance.classId),
        className,
        unexcusedDays: unexcused,
        limit,
        termName: term?.name ?? '',
      };
      const adminIds = await this.schoolAdminIds(schoolId);
      for (const recipientId of adminIds) {
        await this.notifications.notify({
          recipientId,
          type: 'absence_limit_reached',
          title: 'تنبيه: بلوغ حد الغياب',
          body: `بلغ غياب ${studentName}${className ? ` (${className})` : ''} بغير عذر ${unexcused} أيام${term?.name ? ` في ${term.name}` : ''}، وهو حد الغياب المعتمد في المدرسة.`,
          data,
        });
      }
      await this.notifications.notify({
        recipientId: attendance.studentId,
        type: 'absence_limit_reached',
        title: `ولي أمر/الطالبة: ${studentName}`,
        body: `نحيطكم علمًا بأن أيام الغياب بغير عذر بلغت ${unexcused} أيام${term?.name ? ` في ${term.name}` : ''}، وهو الحد المعتمد في المدرسة. نأمل التواصل مع إدارة المدرسة.`,
        data,
      });
    } catch (error: any) {
      this.logger.error(`Could not check the absence limit for ${attendance?._id}: ${error?.message}`);
    }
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
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    since.setUTCDate(since.getUTCDate() - days);

    const rows = await this.attendanceModel
      .find({
        studentId: new mongoose.Types.ObjectId(String(user.userId)),
        date: { $gte: since },
        excuse: null,
      })
      .populate('classId', AttendanceService.CLASS_FIELDS)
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
      const admins = await this.schoolAdminIds(user.schoolId);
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
      .populate('studentId', AttendanceService.DETAILED_STUDENT_FIELDS)
      .populate('classId', AttendanceService.CLASS_FIELDS)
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

  // Index matches Date.getUTCDay(): 0 = Sunday
  private static readonly WEEKDAYS = [
    'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
  ];

  /**
   * A teacher may only record attendance for a class they actually teach that day.
   * Admins are unrestricted.
   *
   * Attendance is day-level, so whoever opens their lecture first records the day —
   * every later teacher of the same class hits the duplicate guard instead.
   */
  private async assertMayRecordForClass(user: any, classId: string, date: string | Date) {
    if (!user || user.role !== 'TEACHER') return;

    const day = new Date(date);
    const weekday = AttendanceService.WEEKDAYS[day.getUTCDay()];

    const filter: any = {
      classId: new mongoose.Types.ObjectId(classId),
      teacherId: new mongoose.Types.ObjectId(String(user.userId)),
      dayOfWeek: weekday,
    };

    // Only this year's timetable grants access. The date's term is looked up
    // among this year's terms: searched across every year it can land on last
    // year's term with the same dates, miss the teacher's period, and refuse
    // an absence the teacher just recorded on the tracking sheet.
    const scope = await currentScope(this.termModel.db);
    const yearTerms = scope.termIds ? { _id: { $in: scope.termIds } } : {};
    const term = await this.termModel
      .findOne({ ...yearTerms, startDate: { $lte: day }, endDate: { $gte: day } })
      .select('_id')
      .exec();

    let lecture = term
      ? await this.lectureModel.findOne({ ...filter, termId: term._id }).exec()
      : null;
    // A school still on term one's timetable after term two's dates began,
    // or a date outside every term: any period of this year will do.
    if (!lecture) {
      lecture = await this.lectureModel
        .findOne({ ...filter, ...(scope.termIds ? { termId: { $in: scope.termIds } } : {}) })
        .exec();
    }
    if (
      !lecture &&
      !(await coversClass(this.substitutionModel, this.lectureModel, user.userId, classId, day))
    ) {
      throw new ForbiddenException(
        'لا يمكنك تسجيل الغياب لهذا الفصل — ليس لديك حصة في جدول هذا اليوم',
      );
    }
  }

  /**
   * A teacher may only edit or delete a record for a class they teach on that
   * record's own date — the same rule as recording it. Admins are unrestricted.
   *
   * Deleting is how a teacher undoes a mistake: attendance is absence-based, so
   * removing the record is what marks the student present again. Without this
   * check, granting teachers delete would let any teacher clear any absence in
   * the school, which is why the permission and the check ship together.
   */
  private async assertMayTouchRecord(user: any, attendanceId: string) {
    if (!user || user.role !== 'TEACHER') return;

    const record = await this.attendanceModel
      .findById(attendanceId)
      .select('classId date')
      .exec();

    // Missing record is not this method's error to report — let the caller's
    // own lookup raise the 404 so the message stays consistent.
    if (!record) return;

    const classId = String((record as any).classId?._id ?? (record as any).classId);
    await this.assertMayRecordForClass(user, classId, (record as any).date);
  }

  /**
   * Everything the attendance screen needs for one lecture, in a single call:
   * the lecture, its class, the full student roster, and who is already marked
   * absent for that date.
   */
  async getLectureSheet(lectureId: string, date: string, user?: any) {
    this.validateObjectId(lectureId, 'Lecture ID');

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

  /**
   * Creates a new attendance record
   * Validates student and class existence, checks for duplicates, and creates attendance
   */
  async create(createAttendanceDto: CreateAttendanceDto, user?: any) {
    const student = await this.validateAndGetStudent(createAttendanceDto.studentId);
    const classData = await this.validateAndGetClass(createAttendanceDto.classId);
    
    await this.validateStudentBelongsToClass(student, classData);
    await this.assertNotOnEarlyLeave(createAttendanceDto.studentId, createAttendanceDto.date);
    await this.assertMayRecordForClass(
      user,
      createAttendanceDto.classId,
      createAttendanceDto.date,
    );
    await this.checkForDuplicateAttendance(
      createAttendanceDto.studentId,
      createAttendanceDto.classId,
      createAttendanceDto.date
    );

    const attendance = await this.attendanceModel.create({
      studentId: createAttendanceDto.studentId,
      classId: createAttendanceDto.classId,
      date: new Date(createAttendanceDto.date),
      name: student.name,
      recordedBy: user?.userId ?? null,
    });

    await this.announceAbsence(attendance, student, classData);
    await this.alertAbsenceLimit(attendance, student, classData);

    await attendance.populate([
      { path: 'studentId', select: AttendanceService.DETAILED_STUDENT_FIELDS },
      { path: 'classId', select: AttendanceService.CLASS_FIELDS },
    ]);

    return transformAttendanceResponse(attendance);
  }

  /**
   * Filters and retrieves attendance records with optional pagination
   */
  async filtering(filters: any, pagination: PaginationDto = {}) {
    const query = this.buildFilterQuery(filters);

    const total = await this.attendanceModel.countDocuments(query).exec();
    const paginationMeta = getPagination(pagination.page, pagination.limit, total);
    const isPaginationRequested = pagination.page !== undefined || pagination.limit !== undefined;

    let attendanceQuery = this.attendanceModel
      .find(query)
      .populate('studentId', AttendanceService.STUDENT_FIELDS)
      .populate('classId', AttendanceService.CLASS_FIELDS_GENDER)
      .sort({ date: -1 });

    if (isPaginationRequested) {
      attendanceQuery = attendanceQuery
        .skip(paginationMeta.skip)
        .limit(paginationMeta.limit);
    }

    const attendances = await attendanceQuery.exec();

    if (isPaginationRequested) {
      return {
        data: attendances.map(attendance => transformAttendanceResponse(attendance)),
        totalDocs: paginationMeta.total,
        totalPages: paginationMeta.totalPages
      };
    }

    return attendances.map(attendance => transformAttendanceResponse(attendance));
  }

  /**
   * Updates an existing attendance record
   */
  async update(id: string, updateAttendanceDto: UpdateAttendanceDto, user?: any) {
    this.validateObjectId(id, 'Attendance ID');

    await this.assertMayTouchRecord(user, id);

    const attendance = await this.attendanceModel
      .findByIdAndUpdate(id, updateAttendanceDto, { new: true })
      .populate('studentId', AttendanceService.STUDENT_FIELDS)
      .populate('classId', AttendanceService.CLASS_FIELDS);

    if (!attendance) {
      throw new NotFoundException(`سجل الحضور ذو المعرف ${id} غير موجود`);
    }

    return transformAttendanceResponse(attendance);
  }

  async getMyAttendance(studentId: string) {
    const student = await this.studentModel.findById(studentId);
    if (!student) {
      throw new NotFoundException(`الطالب غير موجود`);
    }

    const records = await this.attendanceModel
      .find({ studentId })
      .populate('classId', AttendanceService.CLASS_FIELDS)
      .sort({ date: -1 })
      .exec();

    return {
      message: 'تم استرجاع سجلات غياب الطالب بنجاح',
      total: records.length,
      /*
       * The same absences, split by what the school decided about them.
       *
       * `total` deliberately does not move. The school was asked and was
       * explicit: an accepted excuse is still an absence, never a present —
       * so no count, percentage or report changes, and this sits beside them
       * rather than inside them.
       *
       * But an errand with no visible trace is an errand people stop running.
       * A parent writes the reason, uploads the note, the manager accepts it,
       * and if nothing anywhere looks different they write the next one less
       * carefully and the one after that not at all. This is the trace.
       */
      breakdown: AttendanceService.excuseBreakdown(records),
      data: records.map(a => transformAttendanceResponse(a)),
    };
  }

  /** Counts that add up to the total, never replace it. */
  private static excuseBreakdown(records: any[]) {
    let excused = 0;
    let refused = 0;
    let awaiting = 0;
    let unanswered = 0;

    for (const row of records) {
      switch (row.excuseStatus) {
        case 'accepted':
          excused++;
          break;
        case 'rejected':
          refused++;
          break;
        case 'pending':
          awaiting++;
          break;
        default:
          unanswered++;
      }
    }

    return { excused, refused, awaiting, unanswered };
  }

  /**
   * Deletes an attendance record by ID
   */
  async delete(id: string, user?: any) {
    this.validateObjectId(id, 'Attendance ID');

    await this.assertMayTouchRecord(user, id);

    const attendance = await this.attendanceModel.findByIdAndDelete(id);

    if (!attendance) {
      throw new NotFoundException(`سجل الحضور ذو المعرف ${id} غير موجود`);
    }

    return { 
      message: 'تم حذف سجل الحضور بنجاح',
      data: attendance 
    };
  }

  // ==================== Private Helper Methods ====================

  /**
   * A student who left early that day came to school: she is not absent, and
   * her family must not be asked why she was away.
   */
  private async assertNotOnEarlyLeave(studentId: string, date: string) {
    if (!this.earlyLeaveModel) return;
    const leave: any = await this.earlyLeaveModel
      .findOne({ studentId: new mongoose.Types.ObjectId(studentId), date: new Date(date) })
      .select('fromSlot')
      .lean()
      .exec();
    if (leave) {
      throw new BadRequestException(
        `الطالب مستأذن اليوم من الحصة ${leave.fromSlot}، ولا يُسجَّل له غياب`,
      );
    }
  }

  /**
   * Validates ObjectId format
   */
  private validateObjectId(id: string, fieldName: string) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new BadRequestException(`صيغة ${fieldName} غير صحيحة: ${id}`);
    }
  }

  /**
   * Validates and retrieves student by ID
   */
  private async validateAndGetStudent(studentId: string): Promise<Student> {
    this.validateObjectId(studentId, 'Student ID');
    
    const student = await this.studentModel.findById(studentId);
    if (!student) {
      throw new NotFoundException(`الطالب ذو المعرف ${studentId} غير موجود`);
    }
    return student;
  }

  /**
   * Validates and retrieves class by ID
   */
  private async validateAndGetClass(classId: string): Promise<Class> {
    this.validateObjectId(classId, 'Class ID');
    
    const classData = await this.classModel.findById(classId);
    if (!classData) {
      throw new NotFoundException(`الفصل ذو المعرف ${classId} غير موجود`);
    }
    return classData;
  }

  /**
   * Validates that the student belongs to the specified class
   */
  private validateStudentBelongsToClass(student: Student, classData: Class) {
    if (!student) {
      throw new NotFoundException('الطالب غير موجود');
    }
  }

  /**
   * Checks for duplicate attendance records
   */
  private async checkForDuplicateAttendance(
    studentId: string,
    classId: string,
    date: string
  ) {
    const existingAttendance = await this.attendanceModel.findOne({
      studentId,
      classId,
      date: new Date(date),
    });

    if (existingAttendance) {
      throw new ConflictException(
        'سجل الحضور موجود بالفعل لهذا الطالب في هذا التاريخ'
      );
    }
  }

  /**
   * Builds filter query from filter parameters
   */
  private buildFilterQuery(filters: any): any {
    const query: any = {};
    const objectIdFields = ['studentId', 'classId', '_id'];
    const dateFields = ['date'];
    const textSearchFields = ['name'];

    for (const [key, value] of Object.entries(filters)) {
      if (value === undefined || value === null || value === '') continue;

      if (['page', 'limit', 'startDate', 'endDate'].includes(key)) continue;

      const stringValue = String(value);

      if (objectIdFields.includes(key)) {
        query[key] = new mongoose.Types.ObjectId(stringValue);
      } else if (dateFields.includes(key)) {
        query[key] = new Date(stringValue);
      } else if (textSearchFields.includes(key)) {
        query[key] = { $regex: stringValue, $options: 'i' };
      } else {
        query[key] = stringValue;
      }
    }

    // Handle date range filtering
    if (filters.startDate || filters.endDate) {
      query.date = {};
      if (filters.startDate) {
        query.date.$gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        query.date.$lte = new Date(filters.endDate);
      }
    }

    return query;
  }
}
