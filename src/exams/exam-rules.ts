import {
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { Model } from 'mongoose';
import * as mongoose from 'mongoose';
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
import {
  assertMarksConsistent,
  effectiveMarks,
  markPaper as markAnswers,
  normalizeQuestion,
  round2,
  studentQuestion,
} from './question-rules.util';

/**
 * Minutes a submission may arrive after the student's time or the exam's
 * window ran out. The app submits on its own when the timer reaches zero, and
 * that request lands a second or two late; refusing it handed the student a
 * zero for a paper she finished on time.
 */
const SUBMIT_GRACE_MINUTES = 2;

/**
 * What every part of ExamsService works with: the facade's injected dependencies.
 * The parts ask the facade for them at each use rather than keep a copy.
 */
export interface ExamsDeps {
  examModel: Model<Exam>;
  gradesCriteriaModel: Model<GradesCriteria>;
  classModel: Model<Class>;
  lectureModel: Model<Lecture>;
  studentModel: Model<Student>;
  examResultModel: Model<ExamResult>;
  enrollmentModel: Model<Enrollment>;
  subjectOfferingModel: Model<SubjectOffering>;
  studentClassResolver: StudentClassResolverService;
  academicYearModel?: Model<AcademicYear>;
  notifications?: NotificationsService;
  attendanceModel?: Model<Attendance>;
  logger: Logger;
}

/** The rules every part of the exams service shares: who may act, and how a paper is closed and marked. */
export class ExamRules {
  constructor(private readonly deps: () => ExamsDeps) {}

  private get examModel() {
    return this.deps().examModel;
  }

  private get classModel() {
    return this.deps().classModel;
  }

  private get lectureModel() {
    return this.deps().lectureModel;
  }

  private get examResultModel() {
    return this.deps().examResultModel;
  }

  private get subjectOfferingModel() {
    return this.deps().subjectOfferingModel;
  }

  private get studentClassResolver() {
    return this.deps().studentClassResolver;
  }

  private get notifications() {
    return this.deps().notifications;
  }

  private get logger() {
    return this.deps().logger;
  }

   static readonly CLASS_FIELDS_GENDER = 'roomNumber academicYear gender';

   static readonly GRADES_CRITERIA_POPULATE = {
     path: 'gradesCriteriaId',
     populate: {
       path: 'subjectOfferingId',
       populate: { path: 'subjectId', select: 'subjectCode subjectName' },
     },
   };

   static readonly SUBJECT_OFFERING_POPULATE = {
     path: 'subjectOfferingId',
     populate: [
       { path: 'subjectId', select: 'subjectCode subjectName' },
       { path: 'termId', select: 'name startDate endDate' },
       { path: 'gradeLevelId', select: 'name' },
     ],
   };

   static readonly TEACHER_FIELDS = 'name email';

  /**
   * The stored questions, each checked against its type, and the marks
   * either on every question or on none. 400s name the question by number.
   */
  normalizeQuestions(questions: any[]): any[] {
    const normalized = (questions ?? []).map((q, i) => normalizeQuestion(q, `السؤال ${i + 1}`));
    assertMarksConsistent(normalized);
    return normalized;
  }

  /**
   * Verify that a teacher teaches the specified classes with the given subject offering
   */
  async verifyTeacherClassAccess(
    teacherId: string,
    classIds: string[],
    subjectOfferingId: string,
  ): Promise<void> {
    const lectures = await this.lectureModel
      .find({
        teacherId: new mongoose.Types.ObjectId(teacherId),
        subjectOfferingId: new mongoose.Types.ObjectId(subjectOfferingId),
      })
      .select('classId')
      .exec();

    const teacherClassIds = lectures
      .map((lecture: any) => lecture.classId?.toString())
      .filter(Boolean);

    const unauthorizedClasses = classIds.filter(
      (classId) => !teacherClassIds.includes(classId),
    );

    if (unauthorizedClasses.length > 0) {
      // Names, not ids: the teacher reads this message.
      const named = await this.classModel
        .find({ _id: { $in: unauthorizedClasses.filter((id) => mongoose.Types.ObjectId.isValid(id)) } })
        .select('name')
        .lean()
        .exec();
      const names = unauthorizedClasses.map(
        (id) => (named as any[]).find((c) => String(c._id) === id)?.name ?? 'فصل غير معروف',
      );
      throw new ForbiddenException(
        `ليس لديك صلاحية لإنشاء اختبار للفصول: ${names.join('، ')}. يمكنك الإنشاء فقط للفصول التي تدرّس فيها هذه المادة.`,
      );
    }
  }

  /**
   * The classes a final is set for: every class of the grade, that year.
   *
   * One final per subject, per grade, per term — the same paper for every
   * section, or the marks that decide promotion are not comparable. Any
   * teacher who teaches the subject in that grade may set it; it is not
   * hers alone, and it reaches the classes of the other teachers too.
   */
  async finalExamClassIds(teacherId: string, subjectOfferingId: string): Promise<string[]> {
    const offering = await this.subjectOfferingModel
      .findById(subjectOfferingId)
      .populate('termId', 'academicYearId')
      .exec();
    if (!offering) {
      throw new NotFoundException('المادة غير موجودة في هذا الصف والفصل الدراسي');
    }
    if (!(await this.teachesOffering(teacherId, offering._id))) {
      throw new ForbiddenException('يمكن إعداد الامتحان النهائي لمادة تدرّسها في هذا الصف فقط');
    }
    const yearId = (offering.termId as any)?.academicYearId;
    const classes = await this.classModel
      .find({
        gradeLevelId: offering.gradeLevelId,
        ...(yearId ? { academicYearId: yearId } : {}),
        isActive: { $ne: false },
      })
      .select('_id')
      .exec();
    if (!classes.length) {
      throw new BadRequestException('لا توجد فصول في هذا الصف');
    }
    return classes.map((c) => String(c._id));
  }

  async teachesOffering(teacherId: string, subjectOfferingId: any): Promise<boolean> {
    return !!(await this.lectureModel.exists({
      teacherId: new mongoose.Types.ObjectId(String(teacherId)),
      subjectOfferingId: new mongoose.Types.ObjectId(String(subjectOfferingId)),
    }));
  }

  /**
   * A teacher changes an exam she set — or the grade's final, which belongs
   * to every teacher of the subject in that grade. Other roles keep what
   * their permissions grant.
   */
  async assertTeacherMayManage(exam: Exam, user: any): Promise<void> {
    if (user?.role !== 'TEACHER') return;
    if (String(exam.createdBy) === String(user.userId)) return;
    if (exam.examType === 'final' && (await this.teachesOffering(user.userId, exam.subjectOfferingId))) {
      return;
    }
    throw new ForbiddenException('يمكنك تعديل الامتحانات التي أعددتها فقط');
  }

  /** The questions of an exam as a student may see them before grading. */
  forStudent(exam: any): any[] {
    const questions = exam?.questions ?? [];
    const marks = effectiveMarks({ grade: exam?.grade, questions });
    return questions.map((q: any, i: number) => studentQuestion(q, marks[i]));
  }

  /**
   * Only a student of a class the exam is set for sits it. Without this, any
   * signed-in account — another class's student, or a teacher — could open
   * any exam by id, read its questions and leave a result behind.
   */
  async assertStudentMaySit(exam: Exam, user: any): Promise<void> {
    if (user?.role !== 'STUDENT') {
      throw new ForbiddenException('أداء الامتحانات متاح للطلاب فقط');
    }
    // A makeup is for the students picked for it, and nobody else in the class.
    if ((exam as any).makeupOf) {
      if (!((exam as any).studentIds ?? []).some((id: any) => String(id) === String(user.userId))) {
        throw new ForbiddenException('هذا الاختبار البديل غير مخصص لك');
      }
      return;
    }
    const classIds = await this.studentClassResolver.resolveClassIds(user.userId);
    if (!(exam.classIds ?? []).some((c) => classIds.includes(String(c)))) {
      throw new ForbiddenException('هذا الامتحان غير مخصص لفصلك');
    }
    // She sits the original or its makeup, never both.
    if (
      await this.examModel.exists({
        makeupOf: exam._id,
        studentIds: new mongoose.Types.ObjectId(String(user.userId)),
      })
    ) {
      throw new ForbiddenException('لديك اختبار بديل لهذا الاختبار');
    }
  }

  /**
   * Questions are fixed once a student has opened the paper. A changed
   * question or answer key is not re-marked against the papers already
   * handed in, so those students would keep a mark for a different exam.
   */
  async assertQuestionsOpen(examId: any): Promise<void> {
    if (await this.examResultModel.exists({ examId: new mongoose.Types.ObjectId(String(examId)) })) {
      throw new BadRequestException('لا يمكن تعديل الأسئلة بعد أن بدأ الطلاب الامتحان');
    }
  }

  /**
   * Only as many exams of a type count toward the term as the subject's grade
   * distribution allows — the fourth quiz of three is sat and then silently
   * ignored. Counted per class: two teachers of a subject each give their
   * own sections the full number.
   */
  async assertWithinCount(
    gradesCriteria: GradesCriteria,
    subjectOfferingId: string,
    examType: string,
    classIds: string[],
  ): Promise<void> {
    const limits: Record<string, { count: number; label: string }> = {
      quiz: { count: gradesCriteria.quizzesCount ?? 0, label: 'الاختبارات القصيرة' },
      assignment: { count: gradesCriteria.assignmentsCount ?? 0, label: 'الواجبات' },
      // The term grade reads one activity exam.
      activity: { count: 1, label: 'اختبارات الأنشطة' },
    };
    const limit = limits[examType];
    if (!limit) return;
    for (const classId of classIds) {
      const existing = await this.examModel.countDocuments({
        examType,
        // A makeup stands in for an exam; it is not another one of its type.
        makeupOf: null,
        classIds: new mongoose.Types.ObjectId(classId),
        $or: [
          { subjectOfferingId: new mongoose.Types.ObjectId(subjectOfferingId) },
          { gradesCriteriaId: gradesCriteria._id },
        ],
      });
      if (existing >= limit.count) {
        throw new BadRequestException(
          `اكتمل عدد ${limit.label} المحدد لهذه المادة (${limit.count}) في أحد الفصول المختارة`,
        );
      }
    }
  }

  /** When a session's paper closes: her own time, or the exam's window, whichever is first. */
  static deadline(session: any, exam: any): number {
    const ownTime = new Date(session.startedAt).getTime() + Number(exam.duration) * 60000;
    return Math.min(ownTime, new Date(exam.endDate).getTime());
  }

  static expired(session: any, exam: any, now = Date.now()): boolean {
    return now > ExamRules.deadline(session, exam) + SUBMIT_GRACE_MINUTES * 60000;
  }

  /**
   * Mark a paper. One answer per question, the first one sent — counted as
   * sent, the same correct answer repeated scored past 100%. `strict` refuses
   * an unknown question (a live submission); saved drafts skip it instead.
   */
  markPaper(exam: any, answers: { questionId: string; answer: string }[], strict: boolean) {
    // Every question gets an entry. Multiple choice and true/false are
    // marked here; an essay answered is left for the teacher, which leaves
    // the whole paper pending_review with no grade.
    return markAnswers(exam, answers, strict, (id) => {
      throw new BadRequestException(`السؤال ذو المعرف ${id} غير موجود في هذا الامتحان`);
    });
  }

  /**
   * Close a session whose time has run out, marking what she saved.
   * Conditional on it still being open, so it never overwrites a paper the
   * student handed in herself.
   */
  async finalizeSession(session: any, exam: any): Promise<void> {
    if (session.submitted) return;
    const marked = this.markPaper(exam, session.draftAnswers ?? [], false);
    await this.examResultModel.updateOne(
      { _id: session._id, submitted: { $ne: true } },
      {
        submitted: true,
        autoSubmitted: true,
        status: marked.status,
        achievedGrade: marked.achievedGrade,
        percentage: marked.percentage,
        passed: marked.passed,
        answers: marked.results,
      },
    );
  }

  /** exam_graded to the student (and her family, through the student's own delivery). Never throws. */
  async notifyGraded(exam: any, studentId: string, achievedGrade: number): Promise<void> {
    if (!this.notifications) return;
    try {
      const offering: any = await this.subjectOfferingModel
        .findById(exam.subjectOfferingId)
        .populate('subjectId', 'subjectName')
        .lean()
        .exec();
      const subjectName = offering?.subjectId?.subjectName ?? '';
      const grade = round2(Number(exam.grade));
      await this.notifications.notify({
        recipientId: studentId,
        type: 'exam_graded',
        title: 'تم تصحيح اختبار',
        body: `صُحِّح اختبار ${subjectName}، ودرجتك ${achievedGrade} من ${grade}.`,
        data: { examId: String(exam._id), subjectName, achievedGrade, grade },
      });
    } catch (error: any) {
      this.logger.error(`Could not tell ${studentId} that exam ${exam?._id} was graded: ${error?.message}`);
    }
  }
}
