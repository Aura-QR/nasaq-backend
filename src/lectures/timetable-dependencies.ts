import { Model } from 'mongoose';

import { Class } from '../classes/schemas/class.schema';
import { Substitution } from '../duty/schemas/substitution.schema';
import { GradeLevel } from '../grade-levels/schemas/grade-level.schema';
import { School } from '../platform/schools/schemas/school.schema';
import { Stage } from '../stages/schemas/stage.schema';
import { SubjectOffering } from '../subject-offerings/schemas/subject-offering.schema';
import { TeacherAssignment } from '../teacher-assignments/schemas/teacher-assignment.schema';
import { TeacherConstraint } from '../teacher-constraints/schemas/teacher-constraint.schema';
import { Teacher } from '../teachers/schemas/teacher.schema';
import { Term } from '../terms/schemas/term.schema';
import { Lecture } from './schemas/lecture.schema';

/** Read through the facade so replaced dependencies reach every component. */
export interface TimetableDeps {
  lectureModel: Model<Lecture>;
  classModel: Model<Class>;
  subjectOfferingModel: Model<SubjectOffering>;
  teacherAssignmentModel: Model<TeacherAssignment>;
  termModel: Model<Term>;
  teacherModel: Model<Teacher>;
  schoolModel: Model<School>;
  teacherConstraintModel: Model<TeacherConstraint>;
  gradeLevelModel: Model<GradeLevel>;
  stageModel: Model<Stage>;
  substitutionModel?: Model<Substitution>;
}
