import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { School } from '../platform/schools/schemas/school.schema';
import { Teacher } from '../teachers/schemas/teacher.schema';
import { TeacherAttendance } from './schemas/teacher-attendance.schema';
import { TeacherAbsenceExcuse } from './schemas/teacher-absence-excuse.schema';
import { TeacherAbsenceNotice } from './schemas/teacher-absence-notice.schema';
import { NotificationsService } from '../notifications/notifications.service';
import { TeacherAttendanceService } from './teacher-attendance.service';
import { LeaveRequest } from '../duty/schemas/leave-request.schema';
import {
  ABSENCE_SWEEP_MARGIN_MINUTES,
  runSchoolSweep,
  SweepPerson,
  SweepSchoolDoc,
  sweepSchoolAbsenceNotices,
} from '../common/presence/presence-sweep.util';

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error ?? '');

/**
 * After a school day ends, ask each teacher who did not record attendance
 * why she was away.
 *
 * Not during the day: until the day is over a teacher with no check-in is
 * not absent, she is not here yet, and a phone buzzing "you are absent" at
 * ten in the morning at somebody on her way in is the fastest way to make a
 * school switch notifications off.
 *
 * Each school is swept against its own day — its own end time, holidays,
 * timezone — half an hour after that day finishes. The rules for who counts
 * are the same ones the teacher's own list uses (presence-calendar), so
 * she is never notified about a day her list does not show.
 */
@Injectable()
export class TeacherAbsenceSweepService {
  private readonly logger = new Logger(TeacherAbsenceSweepService.name);

  /** Minutes after the school day ends before anyone is asked. */
  static readonly MARGIN_MINUTES = ABSENCE_SWEEP_MARGIN_MINUTES;

  private running = false;

  constructor(
    @InjectModel(School.name) private readonly schoolModel: Model<School>,
    @InjectModel(Teacher.name) private readonly teacherModel: Model<Teacher>,
    @InjectModel(TeacherAttendance.name)
    private readonly attendanceModel: Model<TeacherAttendance>,
    @InjectModel(TeacherAbsenceExcuse.name)
    private readonly excuseModel: Model<TeacherAbsenceExcuse>,
    @InjectModel(TeacherAbsenceNotice.name)
    private readonly noticeModel: Model<TeacherAbsenceNotice>,
    private readonly notifications: NotificationsService,
    // حد غياب المعلمين is checked against the report's own numbers. Optional
    // so a hand-built sweep in a unit test still works without it.
    @Optional() private readonly attendance?: TeacherAttendanceService,
    // A teacher on an approved planned absence is not asked why she is away.
    @Optional()
    @InjectModel(LeaveRequest.name)
    private readonly leaveModel?: Model<LeaveRequest>,
  ) {}

  @Cron('*/15 * * * *', { name: 'teacher-absence-sweep' })
  async sweep(now: Date = new Date()) {
    // A slow run must not overlap the next one and double the work.
    if (this.running) return;
    this.running = true;
    try {
      await runSchoolSweep({
        loadSchools: () =>
          this.schoolModel
            .find({ isActive: { $ne: false } })
            .select('_id settings')
            .setOptions({ skipTenantScope: true })
            .lean<SweepSchoolDoc[]>()
            .exec(),
        sweepSchool: (school) => this.sweepSchool(school, now),
        logSchoolError: (schoolId, error) =>
          this.logger.error(`Sweep failed for school ${String(schoolId)}: ${errorMessage(error)}`),
      });
    } finally {
      this.running = false;
    }
  }

  /** Returns how many teachers were notified — for tests and logs. */
  async sweepSchool(school: SweepSchoolDoc | null | undefined, now: Date = new Date()): Promise<number> {
    const attendanceService = this.attendance;
    return sweepSchoolAbsenceNotices<SweepPerson>({
      personType: 'teacher',
      school,
      now,
      loadDayData: async (_schoolId, date) => {
        const [teachers, present, explained, noticed, planned] = await Promise.all([
          this.teacherModel
            .find({ isActive: true })
            .select('_id name workDays hireDate')
            .lean<SweepPerson[]>()
            .exec(),
          this.attendanceModel.find({ date }).select('teacherId').lean().exec(),
          this.excuseModel.find({ date }).select('teacherId').lean().exec(),
          this.noticeModel.find({ date }).select('teacherId').lean().exec(),
          this.leaveModel
            ? this.leaveModel
                .find({ date, kind: 'full_day', status: 'approved' })
                .select('teacherId')
                .lean()
                .exec()
            : Promise.resolve([] as { teacherId: Types.ObjectId }[]),
        ]);
        return {
          people: teachers,
          skipIds: new Set<string>([
            ...present.map((r) => String(r.teacherId)),
            ...explained.map((r) => String(r.teacherId)),
            ...noticed.map((r) => String(r.teacherId)),
            // «غياب مسبق»: the day off was agreed; nothing to explain.
            ...planned.map((r) => String(r.teacherId)),
          ]),
        };
      },
      loadEverRecorded: async (candidateIds) =>
        new Set(
          (
            await this.attendanceModel
              .distinct('teacherId', {
                teacherId: { $in: candidateIds.map((id) => new Types.ObjectId(String(id))) },
              })
              .exec()
          ).map(String),
        ),
      claimNotice: (teacherId, date) => this.noticeModel.create({ teacherId, date }),
      notify: (input) => this.notifications.notify(input),
      // Then, once per teacher per day (the notice above guarantees it): has
      // this absence brought her to the school's limit for the term? Admins
      // only — she has just been asked for an excuse. Never throws.
      onNoticeClaimed: attendanceService
        ? async (teacher, date, schoolId) => {
            try {
              await attendanceService.alertTeacherAbsenceLimit(teacher, date, schoolId, now);
            } catch (error) {
              this.logger.error(
                `Absence-limit check failed for ${String(teacher._id)}: ${errorMessage(error)}`,
              );
            }
          }
        : undefined,
      logNotifyError: (teacherId, label, error) =>
        this.logger.error(`Could not notify ${String(teacherId)} for ${label}: ${errorMessage(error)}`),
      logSent: (message) => this.logger.log(message),
    });
  }
}
