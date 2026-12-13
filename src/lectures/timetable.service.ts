import { Injectable, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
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

import { TimetableCapacityService } from './timetable-capacity.service';
import { TimetableDeps } from './timetable-dependencies';
import { TimetableFeasibilityService } from './timetable-feasibility.service';
import { TimetableGenerationService } from './timetable-generation.service';
import { TimetablePersistenceService } from './timetable-persistence.service';
import { TimetableRequirementsService } from './timetable-requirements.service';
import { TimetableRules } from './timetable-rules';
import { TimetableSearchService } from './timetable-search.service';
import { TimetableOperations } from './timetable-types';

export { Problem, ProblemType, Requirement } from './timetable-types';

/** Existing public API and Nest injection contract, delegated by responsibility. */
@Injectable()
export class TimetableService {
  private readonly capacity: TimetableCapacityService;
  private readonly requirements: TimetableRequirementsService;
  private readonly feasibility: TimetableFeasibilityService;
  private readonly generation: TimetableGenerationService;
  private readonly rules: TimetableRules;

  constructor(
    @InjectModel(Lecture.name) private readonly lectureModel: Model<Lecture>,
    @InjectModel(Class.name) private readonly classModel: Model<Class>,
    @InjectModel(SubjectOffering.name)
    private readonly subjectOfferingModel: Model<SubjectOffering>,
    @InjectModel(TeacherAssignment.name)
    private readonly teacherAssignmentModel: Model<TeacherAssignment>,
    @InjectModel(Term.name) private readonly termModel: Model<Term>,
    @InjectModel(Teacher.name) private readonly teacherModel: Model<Teacher>,
    @InjectModel(School.name) private readonly schoolModel: Model<School>,
    @InjectModel(TeacherConstraint.name)
    private readonly teacherConstraintModel: Model<TeacherConstraint>,
    // A class knows its grade level, a grade level knows its stage, and the
    // stage is where a kindergarten's fourteen-period day is written.
    @InjectModel(GradeLevel.name)
    private readonly gradeLevelModel: Model<GradeLevel>,
    @InjectModel(Stage.name) private readonly stageModel: Model<Stage>,
    @Optional()
    @InjectModel(Substitution.name)
    private readonly substitutionModel?: Model<Substitution>,
  ) {
    const deps = (): TimetableDeps => ({
      lectureModel: this.lectureModel,
      classModel: this.classModel,
      subjectOfferingModel: this.subjectOfferingModel,
      teacherAssignmentModel: this.teacherAssignmentModel,
      termModel: this.termModel,
      teacherModel: this.teacherModel,
      schoolModel: this.schoolModel,
      teacherConstraintModel: this.teacherConstraintModel,
      gradeLevelModel: this.gradeLevelModel,
      stageModel: this.stageModel,
      substitutionModel: this.substitutionModel,
    });
    // Keep internal calls routed through the facade and dependencies resolved at use time.
    const ops: TimetableOperations = {
      getCapacity: (...args) => this.getCapacity(...args),
      getCapacityByClass: (...args) => this.getCapacityByClass(...args),
      buildRequirements: (...args) => this.buildRequirements(...args),
      loadTeacherBlocks: (...args) => this.loadTeacherBlocks(...args),
    };
    this.rules = new TimetableRules(deps);
    this.capacity = new TimetableCapacityService(deps, ops);
    this.requirements = new TimetableRequirementsService(deps, ops);
    this.feasibility = new TimetableFeasibilityService(deps, ops, this.rules);
    const search = new TimetableSearchService(ops, this.rules);
    const persistence = new TimetablePersistenceService(deps);
    this.generation = new TimetableGenerationService(
      deps,
      ops,
      this.rules,
      search,
      persistence,
    );
  }

  loadTeacherBlocks(termId: string): Promise<Set<string>> {
    return this.rules.loadTeacherBlocks(termId);
  }

  getCapacity(
    ...args: Parameters<TimetableCapacityService['getCapacity']>
  ): ReturnType<TimetableCapacityService['getCapacity']> {
    return this.capacity.getCapacity(...args);
  }

  getCapacityByClass(
    ...args: Parameters<TimetableCapacityService['getCapacityByClass']>
  ): ReturnType<TimetableCapacityService['getCapacityByClass']> {
    return this.capacity.getCapacityByClass(...args);
  }

  buildRequirements(
    ...args: Parameters<TimetableRequirementsService['buildRequirements']>
  ): ReturnType<TimetableRequirementsService['buildRequirements']> {
    return this.requirements.buildRequirements(...args);
  }

  traceAssignments(
    ...args: Parameters<TimetableRequirementsService['traceAssignments']>
  ): ReturnType<TimetableRequirementsService['traceAssignments']> {
    return this.requirements.traceAssignments(...args);
  }

  getFeasibility(
    ...args: Parameters<TimetableFeasibilityService['getFeasibility']>
  ): ReturnType<TimetableFeasibilityService['getFeasibility']> {
    return this.feasibility.getFeasibility(...args);
  }

  generate(
    ...args: Parameters<TimetableGenerationService['generate']>
  ): ReturnType<TimetableGenerationService['generate']> {
    return this.generation.generate(...args);
  }
}
