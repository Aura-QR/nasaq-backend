import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { LecturesController } from './lectures.controller';
import { LecturesService } from './lectures.service';
import { Lecture, LectureSchema } from './schemas/lecture.schema';
import { Preparation, PreparationSchema } from '../preparation/schemas/preparation.schema';
import {
  TeacherConstraint,
  TeacherConstraintSchema,
} from '../teacher-constraints/schemas/teacher-constraint.schema';
import { Class, ClassSchema } from '../classes/schemas/class.schema';
import { Teacher, TeacherSchema } from '../teachers/schemas/teacher.schema';
import { Student, StudentSchema } from 'src/students/schemas/student.schema';
import { SubjectOffering, SubjectOfferingSchema } from '../subject-offerings/schemas/subject-offering.schema';
import { TeacherAssignment, TeacherAssignmentSchema } from '../teacher-assignments/schemas/teacher-assignment.schema';
import { Term, TermSchema } from '../terms/schemas/term.schema';
import { School, SchoolSchema } from '../platform/schools/schemas/school.schema';
import { GradeLevel, GradeLevelSchema } from '../grade-levels/schemas/grade-level.schema';
import { Stage, StageSchema } from '../stages/schemas/stage.schema';
import { TimetableService } from './timetable.service';
import { Substitution, SubstitutionSchema } from '../duty/schemas/substitution.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      // Read by the generator: a blocked cell is never offered.
      { name: TeacherConstraint.name, schema: TeacherConstraintSchema },
      { name: Lecture.name, schema: LectureSchema },
      // Future cover assignments must stay aligned when a lesson is edited or replaced.
      { name: Substitution.name, schema: SubstitutionSchema },
      // Read to narrow a student's timetable to their own week's preparation.
      { name: Preparation.name, schema: PreparationSchema },
      { name: Class.name, schema: ClassSchema },
      { name: Teacher.name, schema: TeacherSchema },
      { name: Student.name, schema: StudentSchema },
      { name: SubjectOffering.name, schema: SubjectOfferingSchema },
      { name: TeacherAssignment.name, schema: TeacherAssignmentSchema },
      { name: Term.name, schema: TermSchema },
      { name: School.name, schema: SchoolSchema },
      // A class knows its grade level, a grade level knows its stage, and the
      // stage is where a kindergarten's own school day is written.
      { name: GradeLevel.name, schema: GradeLevelSchema },
      { name: Stage.name, schema: StageSchema },
    ]),
  ],
  controllers: [LecturesController],
  providers: [LecturesService, TimetableService],
  exports: [LecturesService, TimetableService, MongooseModule],
})
export class LecturesModule {}
