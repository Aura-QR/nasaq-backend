import { Logger, ForbiddenException } from '@nestjs/common';
import { Model } from 'mongoose';
import * as mongoose from 'mongoose';
import { Attendance } from './schemas/attendance.schema';
import { StudentEarlyLeave } from './schemas/student-early-leave.schema';
import { Student } from '../students/schemas/student.schema';
import { Class } from '../classes/schemas/class.schema';
import { Lecture } from '../lectures/schemas/lecture.schema';
import { Term } from '../terms/schemas/term.schema';
import { NotificationsService } from 'src/notifications/notifications.service';
import { PermissionsService } from '../permissions/permissions.service';
import { adminsWhoCanRead } from '../notifications/admin-audience';
import { DailyTrackingService } from '../daily-tracking/daily-tracking.service';
import { Substitution } from '../duty/schemas/substitution.schema';
import { coversClass } from '../duty/substitute-access.util';
import { Admin } from '../admin/schemas/admin.schema';
import { currentScope } from '../terms/current-scope.util';
import { HomeworkService } from '../preparation/homework.service';

/**
 * What every part of AttendanceService works with: the facade's injected dependencies.
 * The parts ask the facade for them at each use rather than keep a copy.
 */
export interface AttendanceDeps {
  attendanceModel: Model<Attendance>;
  studentModel: Model<Student>;
  classModel: Model<Class>;
  lectureModel: Model<Lecture>;
  termModel: Model<Term>;
  adminModel: Model<Admin>;
  notifications: NotificationsService;
  dailyTracking: DailyTrackingService;
  substitutionModel?: Model<Substitution>;
  permissions?: PermissionsService;
  homework?: HomeworkService;
  earlyLeaveModel?: Model<StudentEarlyLeave>;
  logger: Logger;
}

/** What the attendance parts share: who may record for a class, and which administrators hear about it. */
export class AttendanceRules {
  constructor(private readonly deps: () => AttendanceDeps) {}

  private get lectureModel() {
    return this.deps().lectureModel;
  }

  private get termModel() {
    return this.deps().termModel;
  }

  private get adminModel() {
    return this.deps().adminModel;
  }

  private get substitutionModel() {
    return this.deps().substitutionModel;
  }

  private get permissions() {
    return this.deps().permissions;
  }

  // Constants for populate field selections
  static readonly STUDENT_FIELDS = 'name schoolEmail academicYear';

  static readonly CLASS_FIELDS = 'roomNumber academicYear';

  static readonly CLASS_FIELDS_GENDER = 'roomNumber academicYear gender';

  static readonly DETAILED_STUDENT_FIELDS = 'firstName familyName name schoolEmail';

  // Index matches Date.getUTCDay(): 0 = Sunday
  private static readonly WEEKDAYS = [
    'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
  ];

  /**
   * Everyone at the school who should see a family's answer.
   *
   * Sent to all of them rather than to whoever recorded the absence: the
   * teacher who marked the register at eight is not the person who decides
   * whether a medical note is accepted.
   */
  async schoolAdminIds(schoolId: any): Promise<string[]> {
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
   * A teacher may only record attendance for a class they actually teach that day.
   * Admins are unrestricted.
   *
   * Attendance is day-level, so whoever opens their lecture first records the day —
   * every later teacher of the same class hits the duplicate guard instead.
   */
  async assertMayRecordForClass(user: any, classId: string, date: string | Date) {
    if (!user || user.role !== 'TEACHER') return;

    const day = new Date(date);
    const weekday = AttendanceRules.WEEKDAYS[day.getUTCDay()];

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
}
