import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { TermsService } from './terms.service';
import { TermSetupService } from './term-setup.service';
import { TermsController } from './terms.controller';
import { Term, TermSchema } from './schemas/term.schema';
import { SubjectOffering, SubjectOfferingSchema } from '../subject-offerings/schemas/subject-offering.schema';
import { TeacherAssignment, TeacherAssignmentSchema } from '../teacher-assignments/schemas/teacher-assignment.schema';
import { Lecture, LectureSchema } from '../lectures/schemas/lecture.schema';
import { GradesCriteria, GradesCriteriaSchema } from '../grades-criteria/schemas/grades-criteria.schema';
import { TeacherConstraint, TeacherConstraintSchema } from '../teacher-constraints/schemas/teacher-constraint.schema';
import { Teacher, TeacherSchema } from '../teachers/schemas/teacher.schema';
import { Class, ClassSchema } from '../classes/schemas/class.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Term.name, schema: TermSchema },
      // What «تجهيز الترم» copies from one term to the next.
      { name: SubjectOffering.name, schema: SubjectOfferingSchema },
      { name: TeacherAssignment.name, schema: TeacherAssignmentSchema },
      { name: Lecture.name, schema: LectureSchema },
      { name: GradesCriteria.name, schema: GradesCriteriaSchema },
      { name: TeacherConstraint.name, schema: TeacherConstraintSchema },
      { name: Teacher.name, schema: TeacherSchema },
      { name: Class.name, schema: ClassSchema },
    ]),
  ],
  controllers: [TermsController],
  providers: [TermsService, TermSetupService],
  exports: [TermsService],
})
export class TermsModule {}
