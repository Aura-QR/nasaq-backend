import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Exam } from './schemas/exam.schema';
import { ExamResult } from './schemas/exam-result.schema';
import { GradesCriteria } from '../grades-criteria/schemas/grades-criteria.schema';
import { Class } from '../classes/schemas/class.schema';
import { Lecture } from '../lectures/schemas/lecture.schema';
import { Student } from '../students/schemas/student.schema';
import { Enrollment } from '../enrollments/schemas/enrollment.schema';
import { SubjectOffering } from '../subject-offerings/schemas/subject-offering.schema';
import { StudentClassResolverService } from '../enrollments/student-class-resolver.service';
import { AcademicYear } from '../academic-years/schemas/academic-year.schema';
import { NotificationsService } from '../notifications/notifications.service';
import { Attendance } from '../attendance/schemas/attendance.schema';
import { ExamRules, ExamsDeps } from './exam-rules';
import { ExamMakeupService } from './exam-makeup.service';
import { ExamAuthoringService } from './exam-authoring.service';
import { ExamQueriesService } from './exam-queries.service';
import { ExamAnswersService } from './exam-answers.service';
import { ExamGradingService } from './exam-grading.service';

/**
 * Exams. A facade: the work is done by the parts it builds below, each one
 * responsibility, and this class keeps the public methods, the constructor
 * Nest injects and the scheduled job, so its callers are unchanged.
 */
@Injectable()
export class ExamsService {
  private readonly logger = new Logger(ExamsService.name);
  private readonly rules: ExamRules;
  private readonly makeup: ExamMakeupService;
  private readonly authoring: ExamAuthoringService;
  private readonly queries: ExamQueriesService;
  private readonly answers: ExamAnswersService;
  private readonly grading: ExamGradingService;

  constructor(
    @InjectModel(Exam.name) private examModel: Model<Exam>,
    @InjectModel(GradesCriteria.name) private gradesCriteriaModel: Model<GradesCriteria>,
    @InjectModel(Class.name) private classModel: Model<Class>,
    @InjectModel(Lecture.name) private lectureModel: Model<Lecture>,
    @InjectModel(Student.name) private studentModel: Model<Student>,
    @InjectModel(ExamResult.name) private examResultModel: Model<ExamResult>,
    @InjectModel(Enrollment.name) private enrollmentModel: Model<Enrollment>,
    @InjectModel(SubjectOffering.name) private subjectOfferingModel: Model<SubjectOffering>,
    private readonly studentClassResolver: StudentClassResolverService,
    @Optional()
    @InjectModel(AcademicYear.name)
    private readonly academicYearModel?: Model<AcademicYear>,
    // exam_graded, when the teacher finishes marking a paper. Optional so a
    // hand-built service in a unit test still works.
    @Optional()
    private readonly notifications?: NotificationsService,
    // Student absence rows: labels makeup candidates «غياب بعذر» or not.
    @Optional()
    @InjectModel(Attendance.name)
    private readonly attendanceModel?: Model<Attendance>,
  ) {
    // Read at each use, not copied: a dependency replaced on this service
    // after it is built (as some specs do) reaches every part.
    const deps = (): ExamsDeps => ({
      examModel: this.examModel,
      gradesCriteriaModel: this.gradesCriteriaModel,
      classModel: this.classModel,
      lectureModel: this.lectureModel,
      studentModel: this.studentModel,
      examResultModel: this.examResultModel,
      enrollmentModel: this.enrollmentModel,
      subjectOfferingModel: this.subjectOfferingModel,
      studentClassResolver: this.studentClassResolver,
      academicYearModel: this.academicYearModel,
      notifications: this.notifications,
      attendanceModel: this.attendanceModel,
      logger: this.logger,
    });
    this.rules = new ExamRules(deps);
    this.makeup = new ExamMakeupService(deps, this.rules);
    this.authoring = new ExamAuthoringService(deps, this.rules, this.makeup);
    this.queries = new ExamQueriesService(deps, this.rules);
    this.answers = new ExamAnswersService(deps, this.rules);
    this.grading = new ExamGradingService(deps, this.rules);
  }

  create(
    ...args: Parameters<ExamAuthoringService['create']>
  ): ReturnType<ExamAuthoringService['create']> {
    return this.authoring.create(...args);
  }

  getMyExams(
    ...args: Parameters<ExamQueriesService['getMyExams']>
  ): ReturnType<ExamQueriesService['getMyExams']> {
    return this.queries.getMyExams(...args);
  }

  filtering(
    ...args: Parameters<ExamQueriesService['filtering']>
  ): ReturnType<ExamQueriesService['filtering']> {
    return this.queries.filtering(...args);
  }

  findOne(
    ...args: Parameters<ExamQueriesService['findOne']>
  ): ReturnType<ExamQueriesService['findOne']> {
    return this.queries.findOne(...args);
  }

  update(
    ...args: Parameters<ExamAuthoringService['update']>
  ): ReturnType<ExamAuthoringService['update']> {
    return this.authoring.update(...args);
  }

  remove(
    ...args: Parameters<ExamAuthoringService['remove']>
  ): ReturnType<ExamAuthoringService['remove']> {
    return this.authoring.remove(...args);
  }

  updateQuestion(
    ...args: Parameters<ExamAuthoringService['updateQuestion']>
  ): ReturnType<ExamAuthoringService['updateQuestion']> {
    return this.authoring.updateQuestion(...args);
  }

  deleteQuestion(
    ...args: Parameters<ExamAuthoringService['deleteQuestion']>
  ): ReturnType<ExamAuthoringService['deleteQuestion']> {
    return this.authoring.deleteQuestion(...args);
  }

  addQuestion(
    ...args: Parameters<ExamAuthoringService['addQuestion']>
  ): ReturnType<ExamAuthoringService['addQuestion']> {
    return this.authoring.addQuestion(...args);
  }

  @Cron('*/5 * * * *', { name: 'exam-auto-submit' })
  sweepExpiredSessions(
    ...args: Parameters<ExamAnswersService['sweepExpiredSessions']>
  ): ReturnType<ExamAnswersService['sweepExpiredSessions']> {
    return this.answers.sweepExpiredSessions(...args);
  }

  saveAnswers(
    ...args: Parameters<ExamAnswersService['saveAnswers']>
  ): ReturnType<ExamAnswersService['saveAnswers']> {
    return this.answers.saveAnswers(...args);
  }

  startExam(
    ...args: Parameters<ExamAnswersService['startExam']>
  ): ReturnType<ExamAnswersService['startExam']> {
    return this.answers.startExam(...args);
  }

  gradeExam(
    ...args: Parameters<ExamAnswersService['gradeExam']>
  ): ReturnType<ExamAnswersService['gradeExam']> {
    return this.answers.gradeExam(...args);
  }

  getMyResult(
    ...args: Parameters<ExamAnswersService['getMyResult']>
  ): ReturnType<ExamAnswersService['getMyResult']> {
    return this.answers.getMyResult(...args);
  }

  listResults(
    ...args: Parameters<ExamGradingService['listResults']>
  ): ReturnType<ExamGradingService['listResults']> {
    return this.grading.listResults(...args);
  }

  editStudentGrade(
    ...args: Parameters<ExamGradingService['editStudentGrade']>
  ): ReturnType<ExamGradingService['editStudentGrade']> {
    return this.grading.editStudentGrade(...args);
  }

  makeupCandidates(
    ...args: Parameters<ExamMakeupService['makeupCandidates']>
  ): ReturnType<ExamMakeupService['makeupCandidates']> {
    return this.makeup.makeupCandidates(...args);
  }

  createMakeup(
    ...args: Parameters<ExamMakeupService['createMakeup']>
  ): ReturnType<ExamMakeupService['createMakeup']> {
    return this.makeup.createMakeup(...args);
  }

  getReview(
    ...args: Parameters<ExamGradingService['getReview']>
  ): ReturnType<ExamGradingService['getReview']> {
    return this.grading.getReview(...args);
  }

  reviewAnswers(
    ...args: Parameters<ExamGradingService['reviewAnswers']>
  ): ReturnType<ExamGradingService['reviewAnswers']> {
    return this.grading.reviewAnswers(...args);
  }
}
