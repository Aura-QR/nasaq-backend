import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { RemoteLearningController } from './remote-learning.controller';
import { RemoteLearningService } from './remote-learning.service';
import { RemoteLearningStatsService } from './remote-learning-stats.service';
import { RemoteDay, RemoteDaySchema } from './schemas/remote-day.schema';
import { RemoteLessonLink, RemoteLessonLinkSchema } from './schemas/remote-lesson-link.schema';
import { Lecture, LectureSchema } from '../lectures/schemas/lecture.schema';
import { Class, ClassSchema } from '../classes/schemas/class.schema';
import { GradeLevel, GradeLevelSchema } from '../grade-levels/schemas/grade-level.schema';
import { Stage, StageSchema } from '../stages/schemas/stage.schema';
import { Teacher, TeacherSchema } from '../teachers/schemas/teacher.schema';
import { Student, StudentSchema } from '../students/schemas/student.schema';
import { TeacherAttendance, TeacherAttendanceSchema } from '../teacher-attendance/schemas/teacher-attendance.schema';
import { TeacherAbsenceExcuse, TeacherAbsenceExcuseSchema } from '../teacher-attendance/schemas/teacher-absence-excuse.schema';
import { LeaveRequest, LeaveRequestSchema } from '../duty/schemas/leave-request.schema';
import { Attendance, AttendanceSchema } from '../attendance/schemas/attendance.schema';
import { DailyTracking, DailyTrackingSchema } from '../daily-tracking/schemas/daily-tracking.schema';
import { Preparation, PreparationSchema } from '../preparation/schemas/preparation.schema';
import { PreparationResource, PreparationResourceSchema } from '../preparation/schemas/preparation-resource.schema';
import { HomeworkSubmission, HomeworkSubmissionSchema } from '../preparation/schemas/homework-submission.schema';
import { Exam, ExamSchema } from '../exams/schemas/exam.schema';
import { ExamResult, ExamResultSchema } from '../exams/schemas/exam-result.schema';
import { NotificationsModule } from '../notifications/notifications.module';
import { CaslModule } from '../casl/casl.module';

@Module({
  imports: [
    NotificationsModule,
    CaslModule,
    MongooseModule.forFeature([
      { name: RemoteDay.name, schema: RemoteDaySchema },
      { name: RemoteLessonLink.name, schema: RemoteLessonLinkSchema },
      { name: Lecture.name, schema: LectureSchema },
      { name: Class.name, schema: ClassSchema },
      { name: GradeLevel.name, schema: GradeLevelSchema },
      { name: Stage.name, schema: StageSchema },
      { name: Teacher.name, schema: TeacherSchema },
      { name: Student.name, schema: StudentSchema },
      // Read-only, for the platform statistics.
      { name: TeacherAttendance.name, schema: TeacherAttendanceSchema },
      { name: Attendance.name, schema: AttendanceSchema },
      { name: DailyTracking.name, schema: DailyTrackingSchema },
      { name: Preparation.name, schema: PreparationSchema },
      { name: PreparationResource.name, schema: PreparationResourceSchema },
      { name: HomeworkSubmission.name, schema: HomeworkSubmissionSchema },
      { name: Exam.name, schema: ExamSchema },
      { name: ExamResult.name, schema: ExamResultSchema },
      // Read directly: importing TeacherAttendanceModule would be circular.
      { name: TeacherAbsenceExcuse.name, schema: TeacherAbsenceExcuseSchema },
      { name: LeaveRequest.name, schema: LeaveRequestSchema },
    ]),
  ],
  controllers: [RemoteLearningController],
  providers: [RemoteLearningService, RemoteLearningStatsService],
  exports: [RemoteLearningService],
})
export class RemoteLearningModule {}
