import { BadRequestException } from '@nestjs/common';
import { Model } from 'mongoose';
import * as mongoose from 'mongoose';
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

export const WEEKDAY_NAMES = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];

/**
 * A calendar day, not an instant. A lesson on the 2nd is on the 2nd in every
 * timezone, so days are anchored at UTC midnight and never shifted.
 */
export function dayStart(value: string | Date): Date {
  const raw = typeof value === 'string' ? value.trim() : value;
  const parsed =
    typeof raw === 'string'
      ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00.000Z` : raw)
      : raw;

  if (!parsed || Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(`تاريخ غير صالح: "${value}"`);
  }

  return new Date(
    Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()),
  );
}

/** An administrator is known by name when one was given, else by username. */
export const adminName = (admin: any): string =>
  String(admin?.fullName || '').trim() || admin?.username || '';

/**
 * What every part of DutyService works with: the facade's injected dependencies.
 * The parts ask the facade for them at each use rather than keep a copy.
 */
export interface DutyDeps {
  leaveModel: Model<LeaveRequest>;
  supervisorModel: Model<DutySupervisor>;
  substitutionModel: Model<Substitution>;
  teacherModel: Model<Teacher>;
  lectureModel: Model<Lecture>;
  attendanceModel: Model<TeacherAttendance>;
  termModel: Model<Term>;
  classModel: Model<Class>;
  adminModel: Model<Admin>;
  staffAttendanceModel: Model<StaffAttendance>;
  staffLeaveModel: Model<StaffLeaveRequest>;
  notifications: NotificationsService;
  permissions?: PermissionsService;
  /** Called through DutyService, so a replacement made on the service reaches the parts. */
  findSubstituteConflicts: DutyCommon['findSubstituteConflicts'];
}

/** What the duty parts share: the school's settings, and whether a substitute is already busy. */
export class DutyCommon {
  constructor(private readonly deps: () => DutyDeps) {}

  private get leaveModel() {
    return this.deps().leaveModel;
  }

  private get substitutionModel() {
    return this.deps().substitutionModel;
  }

  private get lectureModel() {
    return this.deps().lectureModel;
  }

  /** The school's settings block, or {} — for its week, holidays and timezone. */
  async schoolSettings(schoolId: any): Promise<any> {
    const School = this.leaveModel.db?.models?.['School'];
    if (!School || !schoolId || !mongoose.Types.ObjectId.isValid(String(schoolId))) return {};
    const school: any = await School.findById(schoolId)
      .select('settings')
      .setOptions({ skipTenantScope: true })
      .lean()
      .exec();
    return school?.settings ?? {};
  }

  /**
   * Everything already claiming this teacher at this hour: their own lecture
   * in the slot, and any cover they have already been given.
   */
  async findSubstituteConflicts(
    date: Date,
    substituteTeacherId: string,
    lecture: any,
  ): Promise<string[]> {
    const reasons: string[] = [];

    const ownLecture = await this.lectureModel
      .findOne({
        teacherId: substituteTeacherId,
        dayOfWeek: lecture.dayOfWeek,
        slot: lecture.slot,
        termId: lecture.termId,
      })
      .lean()
      .exec();
    if (ownLecture) reasons.push('لديه حصة في الخانة نفسها');

    // Every other cover that day, not just one: with covers in periods 2 and
    // 4, reading only the first would let a second period-4 cover through.
    const otherCovers: any[] = await this.substitutionModel
      .find({
        date,
        substituteTeacherId,
        lectureId: { $ne: lecture._id },
      })
      .select('lectureId slot')
      .lean()
      .exec();

    if (otherCovers.length > 0) {
      const savedSlotConflict = otherCovers.some((cover) => Number(cover.slot) === lecture.slot);
      const scheduledSlotConflict = await this.lectureModel
        .exists({ _id: { $in: otherCovers.map((c) => c.lectureId) }, slot: lecture.slot })
        .exec();
      if (savedSlotConflict || scheduledSlotConflict) {
        reasons.push('مكلّف بحصة احتياط أخرى في الخانة نفسها');
      }
    }

    return reasons;
  }
}
