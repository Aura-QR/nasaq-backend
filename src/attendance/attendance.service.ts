import {
  Injectable,
  Logger,
  Inject,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Attendance } from './schemas/attendance.schema';
import { StudentEarlyLeave } from './schemas/student-early-leave.schema';
import { Student } from '../students/schemas/student.schema';
import { Class } from '../classes/schemas/class.schema';
import { Lecture } from '../lectures/schemas/lecture.schema';
import { Term } from '../terms/schemas/term.schema';
import { NotificationsService } from 'src/notifications/notifications.service';
import { PermissionsService } from '../permissions/permissions.service';
import { DailyTrackingService } from '../daily-tracking/daily-tracking.service';
import { Substitution } from '../duty/schemas/substitution.schema';
import { Admin } from '../admin/schemas/admin.schema';
import { HomeworkService } from '../preparation/homework.service';
import { AttendanceRules, AttendanceDeps } from './attendance-rules';
import { AttendanceExcusesService } from './attendance-excuses.service';
import { AttendanceSheetService } from './attendance-sheet.service';
import { AttendanceRecordsService } from './attendance-records.service';

/**
 * Student attendance. A facade: the work is done by the parts it builds below,
 * each one responsibility, and this class keeps the public methods and the
 * constructor Nest injects, so its callers are unchanged.
 */
@Injectable()
export class AttendanceService {
  private readonly logger = new Logger(AttendanceService.name);
  private readonly rules: AttendanceRules;
  private readonly excuses: AttendanceExcusesService;
  private readonly sheet: AttendanceSheetService;
  private readonly records: AttendanceRecordsService;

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
  ) {
    // Read at each use, not copied: a dependency replaced on this service
    // after it is built (as some specs do) reaches every part.
    const deps = (): AttendanceDeps => ({
      attendanceModel: this.attendanceModel,
      studentModel: this.studentModel,
      classModel: this.classModel,
      lectureModel: this.lectureModel,
      termModel: this.termModel,
      adminModel: this.adminModel,
      notifications: this.notifications,
      dailyTracking: this.dailyTracking,
      substitutionModel: this.substitutionModel,
      permissions: this.permissions,
      homework: this.homework,
      earlyLeaveModel: this.earlyLeaveModel,
      logger: this.logger,
    });
    this.rules = new AttendanceRules(deps);
    this.excuses = new AttendanceExcusesService(deps, this.rules);
    this.sheet = new AttendanceSheetService(deps);
    this.records = new AttendanceRecordsService(deps, this.rules);
  }

  pendingExcuses(
    ...args: Parameters<AttendanceExcusesService['pendingExcuses']>
  ): ReturnType<AttendanceExcusesService['pendingExcuses']> {
    return this.excuses.pendingExcuses(...args);
  }

  submitExcuse(
    ...args: Parameters<AttendanceExcusesService['submitExcuse']>
  ): ReturnType<AttendanceExcusesService['submitExcuse']> {
    return this.excuses.submitExcuse(...args);
  }

  listExcuses(
    ...args: Parameters<AttendanceExcusesService['listExcuses']>
  ): ReturnType<AttendanceExcusesService['listExcuses']> {
    return this.excuses.listExcuses(...args);
  }

  reviewExcuse(
    ...args: Parameters<AttendanceExcusesService['reviewExcuse']>
  ): ReturnType<AttendanceExcusesService['reviewExcuse']> {
    return this.excuses.reviewExcuse(...args);
  }

  getLectureSheet(
    ...args: Parameters<AttendanceSheetService['getLectureSheet']>
  ): ReturnType<AttendanceSheetService['getLectureSheet']> {
    return this.sheet.getLectureSheet(...args);
  }

  create(
    ...args: Parameters<AttendanceRecordsService['create']>
  ): ReturnType<AttendanceRecordsService['create']> {
    return this.records.create(...args);
  }

  filtering(
    ...args: Parameters<AttendanceRecordsService['filtering']>
  ): ReturnType<AttendanceRecordsService['filtering']> {
    return this.records.filtering(...args);
  }

  update(
    ...args: Parameters<AttendanceRecordsService['update']>
  ): ReturnType<AttendanceRecordsService['update']> {
    return this.records.update(...args);
  }

  getMyAttendance(
    ...args: Parameters<AttendanceRecordsService['getMyAttendance']>
  ): ReturnType<AttendanceRecordsService['getMyAttendance']> {
    return this.records.getMyAttendance(...args);
  }

  delete(
    ...args: Parameters<AttendanceRecordsService['delete']>
  ): ReturnType<AttendanceRecordsService['delete']> {
    return this.records.delete(...args);
  }

  // Still reachable on the service, where a spec calls it.
  private assertMayRecordForClass(
    ...args: Parameters<AttendanceRules['assertMayRecordForClass']>
  ): ReturnType<AttendanceRules['assertMayRecordForClass']> {
    return this.rules.assertMayRecordForClass(...args);
  }
}
