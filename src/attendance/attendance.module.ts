import { Substitution, SubstitutionSchema } from '../duty/schemas/substitution.schema';
import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AttendanceController } from './attendance.controller';
import { AttendanceService } from './attendance.service';
import { Attendance, AttendanceSchema } from './schemas/attendance.schema';
import { StudentEarlyLeave, StudentEarlyLeaveSchema } from './schemas/student-early-leave.schema';
import { EarlyLeaveService } from './early-leave.service';
import { Student, StudentSchema } from '../students/schemas/student.schema';
import { Class, ClassSchema } from '../classes/schemas/class.schema';
import { Lecture, LectureSchema } from '../lectures/schemas/lecture.schema';
import { Term, TermSchema } from '../terms/schemas/term.schema';
import { NotificationsModule } from '../notifications/notifications.module';
import { PermissionsModule } from '../permissions/permissions.module';
import { Admin, AdminSchema } from 'src/admin/schemas/admin.schema';
import { DailyTrackingModule } from '../daily-tracking/daily-tracking.module';
import { PreparationContentModule } from '../preparation/preparation-content.module';

@Module({
  imports: [
    NotificationsModule,
    // Who among the managers hears about what: the permissions screen.
    PermissionsModule,
    // See AttendanceService's constructor for why this is circular.
    forwardRef(() => DailyTrackingModule),
    // The sheet names the homework due in its period.
    PreparationContentModule,
    MongooseModule.forFeature([
      { name: Attendance.name, schema: AttendanceSchema },
      { name: Student.name, schema: StudentSchema },
      { name: Class.name, schema: ClassSchema },
      { name: Lecture.name, schema: LectureSchema },
      { name: Term.name, schema: TermSchema },
      { name: Admin.name, schema: AdminSchema },
      // Read to let a period's substitute act on it for the day.
      { name: Substitution.name, schema: SubstitutionSchema },
      // «استئذان طالب»: read by the sheet, the absence guard and daily tracking.
      { name: StudentEarlyLeave.name, schema: StudentEarlyLeaveSchema },
    ]),
  ],
  controllers: [AttendanceController],
  providers: [AttendanceService, EarlyLeaveService],
  exports: [AttendanceService, MongooseModule],
})
export class AttendanceModule {}
