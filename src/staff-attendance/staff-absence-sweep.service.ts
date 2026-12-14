import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Admin } from '../admin/schemas/admin.schema';
import { School } from '../platform/schools/schemas/school.schema';
import { NotificationsService } from '../notifications/notifications.service';
import { settingsForStaff } from './staff-schedule.util';
import { ATTENDANCE_STAFF_ROLES } from './dto/staff-attendance.dto';
import { StaffAttendance } from './schemas/staff-attendance.schema';
import {
  StaffAbsenceExcuse,
  StaffAbsenceNotice,
} from './schemas/staff-absence-excuse.schema';
import {
  ABSENCE_SWEEP_MARGIN_MINUTES,
  runSchoolSweep,
  SweepPerson,
  SweepSchoolDoc,
  sweepSchoolAbsenceNotices,
} from '../common/presence/presence-sweep.util';
import { PresenceSettings } from '../common/presence/presence-types';

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error ?? '');

/**
 * After the school day ends, ask each staff member who did not check in why
 * they were away. The teacher sweep (TeacherAbsenceSweepService), for
 * supervisors, managers and service staff.
 *
 * Only for schools using staff check-in, only half an hour after that
 * person's own day ends, only for people who have checked in at least once,
 * and once per person per day.
 */
@Injectable()
export class StaffAbsenceSweepService {
  private readonly logger = new Logger(StaffAbsenceSweepService.name);

  static readonly MARGIN_MINUTES = ABSENCE_SWEEP_MARGIN_MINUTES;

  private running = false;

  constructor(
    @InjectModel(School.name) private readonly schools: Model<School>,
    @InjectModel(Admin.name) private readonly admins: Model<Admin>,
    @InjectModel(StaffAttendance.name) private readonly records: Model<StaffAttendance>,
    @InjectModel(StaffAbsenceExcuse.name) private readonly excuses: Model<StaffAbsenceExcuse>,
    @InjectModel(StaffAbsenceNotice.name) private readonly notices: Model<StaffAbsenceNotice>,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron('*/15 * * * *', { name: 'staff-absence-sweep' })
  async sweep(now: Date = new Date()) {
    if (this.running) return;
    this.running = true;
    try {
      await runSchoolSweep({
        loadSchools: () =>
          this.schools
            .find({ isActive: { $ne: false } })
            .select('_id settings')
            .setOptions({ skipTenantScope: true })
            .lean<SweepSchoolDoc[]>()
            .exec(),
        sweepSchool: (school) => this.sweepSchool(school, now),
        logSchoolError: (schoolId, error) =>
          this.logger.error(`Staff sweep failed for school ${String(schoolId)}: ${errorMessage(error)}`),
      });
    } finally {
      this.running = false;
    }
  }

  /** Returns how many people were notified — for tests and logs. */
  async sweepSchool(school: SweepSchoolDoc | null | undefined, now: Date = new Date()): Promise<number> {
    return sweepSchoolAbsenceNotices<SweepPerson>({
      personType: 'staff',
      school,
      now,
      // Asked once each person's own day is over: the guard who leaves at 13:30
      // is asked before the administrator who leaves at 14:00, and somebody
      // who works a day the school does not is asked about it.
      scheduleFor: (settings, person) => settingsForStaff(settings, person) as PresenceSettings,
      loadDayData: async (schoolId, date) => {
        const [everyone, present, explained, noticed] = await Promise.all([
          this.admins
            .find({ schoolId: new Types.ObjectId(schoolId), role: { $in: ATTENDANCE_STAFF_ROLES } })
            .select('_id createdAt workSchedule')
            .lean<SweepPerson[]>(),
          this.records.find({ date }).select('staffId').lean(),
          this.excuses.find({ date }).select('staffId').lean(),
          this.notices.find({ date }).select('staffId').lean(),
        ]);
        return {
          people: everyone,
          skipIds: new Set<string>([
            ...present.map((r) => String(r.staffId)),
            ...explained.map((r) => String(r.staffId)),
            ...noticed.map((r) => String(r.staffId)),
          ]),
        };
      },
      loadEverRecorded: async (candidateIds) =>
        new Set(
          (
            await this.records
              .distinct('staffId', { staffId: { $in: candidateIds } })
              .exec()
          ).map(String),
        ),
      claimNotice: (staffId, date) => this.notices.create({ staffId, date }),
      notify: (input) => this.notifications.notify(input),
      logNotifyError: (staffId, label, error) =>
        this.logger.error(`Could not notify staff ${String(staffId)} for ${label}: ${errorMessage(error)}`),
      logSent: (message) => this.logger.log(message),
    });
  }
}
