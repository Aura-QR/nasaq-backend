import { Injectable, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { LeaveRequest } from './schemas/leave-request.schema';
import { DutySupervisor } from './schemas/duty-supervisor.schema';
import { Substitution } from './schemas/substitution.schema';
import { Admin } from '../admin/schemas/admin.schema';
import { StaffAttendance } from '../staff-attendance/schemas/staff-attendance.schema';
import { StaffLeaveRequest } from '../staff-attendance/schemas/staff-leave-request.schema';
import { Teacher } from '../teachers/schemas/teacher.schema';
import { Lecture } from '../lectures/schemas/lecture.schema';
import { TeacherAttendance } from '../teacher-attendance/schemas/teacher-attendance.schema';
import { Term } from '../terms/schemas/term.schema';
import { Class } from '../classes/schemas/class.schema';
import { NotificationsService } from '../notifications/notifications.service';
import { PermissionsService } from '../permissions/permissions.service';
import { DutyCommon, DutyDeps } from './duty-common';
import { DutyLeaveService } from './duty-leave.service';
import { DutySupervisorsService } from './duty-supervisors.service';
import { DutySubstitutionsService } from './duty-substitutions.service';
import { DutyReportsService } from './duty-reports.service';
import { DutyCoverageService } from './duty-coverage.service';

/**
 * Duty: leave requests, duty supervisors, substitutions and the cover board.
 * A facade: the work is done by the parts it builds below, each one
 * responsibility, and this class keeps the public methods and the constructor
 * Nest injects, so its callers are unchanged.
 */
@Injectable()
export class DutyService {
  private readonly common: DutyCommon;
  private readonly leave: DutyLeaveService;
  private readonly supervisors: DutySupervisorsService;
  private readonly substitutions: DutySubstitutionsService;
  private readonly reports: DutyReportsService;
  private readonly coverage: DutyCoverageService;

  constructor(
    @InjectModel(LeaveRequest.name)
    private readonly leaveModel: Model<LeaveRequest>,
    @InjectModel(DutySupervisor.name)
    private readonly supervisorModel: Model<DutySupervisor>,
    @InjectModel(Substitution.name)
    private readonly substitutionModel: Model<Substitution>,
    @InjectModel(Teacher.name) private readonly teacherModel: Model<Teacher>,
    @InjectModel(Lecture.name) private readonly lectureModel: Model<Lecture>,
    @InjectModel(TeacherAttendance.name)
    private readonly attendanceModel: Model<TeacherAttendance>,
    @InjectModel(Term.name) private readonly termModel: Model<Term>,
    @InjectModel(Class.name) private readonly classModel: Model<Class>,
    @InjectModel(Admin.name) private readonly adminModel: Model<Admin>,
    @InjectModel(StaffAttendance.name)
    private readonly staffAttendanceModel: Model<StaffAttendance>,
    @InjectModel(StaffLeaveRequest.name)
    private readonly staffLeaveModel: Model<StaffLeaveRequest>,
    private readonly notifications: NotificationsService,
    // Optional: without it every administrator is told (adminsWhoCanRead).
    @Optional() private readonly permissions?: PermissionsService,
  ) {
    // Read at each use, not copied: a dependency replaced on this service
    // after it is built (as some specs do) reaches every part.
    const deps = (): DutyDeps => ({
      leaveModel: this.leaveModel,
      supervisorModel: this.supervisorModel,
      substitutionModel: this.substitutionModel,
      teacherModel: this.teacherModel,
      lectureModel: this.lectureModel,
      attendanceModel: this.attendanceModel,
      termModel: this.termModel,
      classModel: this.classModel,
      adminModel: this.adminModel,
      staffAttendanceModel: this.staffAttendanceModel,
      staffLeaveModel: this.staffLeaveModel,
      notifications: this.notifications,
      permissions: this.permissions,
      findSubstituteConflicts: (...args) =>
        this.findSubstituteConflicts(...args),
    });
    this.common = new DutyCommon(deps);
    this.leave = new DutyLeaveService(deps, this.common);
    this.supervisors = new DutySupervisorsService(deps);
    this.substitutions = new DutySubstitutionsService(deps, this.common);
    this.reports = new DutyReportsService(deps);
    this.coverage = new DutyCoverageService(deps, this.common);
  }

  createLeaveRequest(
    ...args: Parameters<DutyLeaveService['createLeaveRequest']>
  ): ReturnType<DutyLeaveService['createLeaveRequest']> {
    return this.leave.createLeaveRequest(...args);
  }

  listLeaveRequests(
    ...args: Parameters<DutyLeaveService['listLeaveRequests']>
  ): ReturnType<DutyLeaveService['listLeaveRequests']> {
    return this.leave.listLeaveRequests(...args);
  }

  reviewLeaveRequest(
    ...args: Parameters<DutyLeaveService['reviewLeaveRequest']>
  ): ReturnType<DutyLeaveService['reviewLeaveRequest']> {
    return this.leave.reviewLeaveRequest(...args);
  }

  cancelLeaveRequest(
    ...args: Parameters<DutyLeaveService['cancelLeaveRequest']>
  ): ReturnType<DutyLeaveService['cancelLeaveRequest']> {
    return this.leave.cancelLeaveRequest(...args);
  }

  findApprovedLeave(
    ...args: Parameters<DutyLeaveService['findApprovedLeave']>
  ): ReturnType<DutyLeaveService['findApprovedLeave']> {
    return this.leave.findApprovedLeave(...args);
  }

  setSupervisors(
    ...args: Parameters<DutySupervisorsService['setSupervisors']>
  ): ReturnType<DutySupervisorsService['setSupervisors']> {
    return this.supervisors.setSupervisors(...args);
  }

  getSupervisors(
    ...args: Parameters<DutySupervisorsService['getSupervisors']>
  ): ReturnType<DutySupervisorsService['getSupervisors']> {
    return this.supervisors.getSupervisors(...args);
  }

  createSubstitution(
    ...args: Parameters<DutySubstitutionsService['createSubstitution']>
  ): ReturnType<DutySubstitutionsService['createSubstitution']> {
    return this.substitutions.createSubstitution(...args);
  }

  removeSubstitution(
    ...args: Parameters<DutySubstitutionsService['removeSubstitution']>
  ): ReturnType<DutySubstitutionsService['removeSubstitution']> {
    return this.substitutions.removeSubstitution(...args);
  }

  listSubstitutions(
    ...args: Parameters<DutySubstitutionsService['listSubstitutions']>
  ): ReturnType<DutySubstitutionsService['listSubstitutions']> {
    return this.substitutions.listSubstitutions(...args);
  }

  getMyDay(
    ...args: Parameters<DutyReportsService['getMyDay']>
  ): ReturnType<DutyReportsService['getMyDay']> {
    return this.reports.getMyDay(...args);
  }

  getCoverReport(
    ...args: Parameters<DutyReportsService['getCoverReport']>
  ): ReturnType<DutyReportsService['getCoverReport']> {
    return this.reports.getCoverReport(...args);
  }

  getCoverage(
    ...args: Parameters<DutyCoverageService['getCoverage']>
  ): ReturnType<DutyCoverageService['getCoverage']> {
    return this.coverage.getCoverage(...args);
  }

  // Kept on the service: the parts call it through here, so a spy on it
  // (as a spec sets) is what they call.
  private findSubstituteConflicts(
    ...args: Parameters<DutyCommon['findSubstituteConflicts']>
  ): ReturnType<DutyCommon['findSubstituteConflicts']> {
    return this.common.findSubstituteConflicts(...args);
  }
}
