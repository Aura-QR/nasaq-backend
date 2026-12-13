import {
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import * as mongoose from 'mongoose';
import { ReviewExamDto } from './dto/review-exam.dto';
import {
  allMarksSet,
  effectiveMarks,
  isQuarter,
  presentAnswers,
  round2,
  scorePaper,
} from './question-rules.util';
import { validateObjectId } from '../common/utils/object-id.util';
import { ExamRules, ExamsDeps } from './exam-rules';

/** Who may mark essays besides the subject's teacher. */
const REVIEW_ADMIN_ROLES = ['OWNER', 'SUPERVISOR', 'MANAGER', 'SUPER_ADMIN'];

/** An essay answer still waiting for the teacher. Old rows have no type, so never. */
const isPendingEssay = (a: any) => a?.type === 'essay' && (a.earned === null || a.earned === undefined);

/** The teacher's side of results: the list, editing a mark, and marking essays. */
export class ExamGradingService {
  constructor(
    private readonly deps: () => ExamsDeps,
    private readonly rules: ExamRules,
  ) {}

  private get examModel() {
    return this.deps().examModel;
  }

  private get classModel() {
    return this.deps().classModel;
  }

  private get lectureModel() {
    return this.deps().lectureModel;
  }

  private get studentModel() {
    return this.deps().studentModel;
  }

  private get examResultModel() {
    return this.deps().examResultModel;
  }

  private get studentClassResolver() {
    return this.deps().studentClassResolver;
  }

  /**
   * Who sat this exam, and what they scored.
   *
   * PATCH /exams/:examId/students/:studentId/grade existed with nothing to
   * drive it: GET /exams/:id returns the exam, its questions and its classes
   * but no results, so a teacher could set a mark and never read one. They
   * could not see who had taken the exam, what it currently said, or why a
   * student they picked answered 404 — editStudentGrade requires an existing
   * ExamResult, which only exists once the student has started the exam.
   *
   * Mirrors GET /projects/:id/submissions, which is the same question asked
   * of a project and has worked all along.
   *
   * Ownership is checked the same way editStudentGrade checks it — a lecture
   * for this teacher on this offering — so read and write agree. Without that,
   * a teacher could enumerate another subject's results and simply be refused
   * on the write.
   */
  async listResults(examId: string, user: any) {
    validateObjectId(examId, 'معرف exam');

    const exam = await this.examModel
      .findById(examId)
      .select('_id grade examType subjectOfferingId classIds duration endDate questions makeupOf studentIds')
      .exec();
    if (!exam) {
      throw new NotFoundException(`الامتحان ذو المعرف ${examId} غير موجود`);
    }

    if (user?.role === 'TEACHER') {
      const lecture = await this.lectureModel.findOne({
        teacherId: new mongoose.Types.ObjectId(String(user.userId)),
        subjectOfferingId: exam.subjectOfferingId,
      });
      if (!lecture) {
        throw new ForbiddenException('ليس لديك صلاحية لعرض نتائج هذه المادة');
      }
    }

    // Papers whose time ran out are marked from what was saved before the
    // list is read, not up to five minutes later.
    const open = await this.examResultModel
      .find({ examId: new mongoose.Types.ObjectId(examId), submitted: { $ne: true } })
      .exec();
    for (const session of open) {
      if (ExamRules.expired(session, exam)) await this.rules.finalizeSession(session, exam);
    }

    const own = await this.examResultModel
      .find({ examId: new mongoose.Types.ObjectId(examId) })
      .populate({ path: 'studentId', select: 'name schoolEmail classId' })
      .sort({ createdAt: 1 })
      .exec();

    // One sheet for the exam: the makeup papers sit on it as rows, marked
    // with the makeup they came from. The original's paper wins if both exist.
    const fromMakeup = new Map<string, string>();
    // makeupId → the makeup itself, to read its papers' answers against.
    const makeupShape = new Map<string, any>();
    let results: any[] = own;
    if (!(exam as any).makeupOf) {
      const makeups: any[] = await this.examModel
        .find({ makeupOf: exam._id })
        .select('_id grade duration endDate questions studentIds')
        .lean()
        .exec();
      if (makeups.length) {
        for (const makeup of makeups) makeupShape.set(String(makeup._id), makeup);
        for (const makeup of makeups) {
          const openOnMakeup = await this.examResultModel.find({ examId: makeup._id, submitted: { $ne: true } }).exec();
          for (const session of openOnMakeup) {
            if (ExamRules.expired(session, makeup)) await this.rules.finalizeSession(session, makeup);
          }
        }
        const seen = new Set(own.map((r: any) => String(r.studentId?._id ?? r.studentId)));
        const extra = await this.examResultModel
          .find({ examId: { $in: makeups.map((x) => x._id) } })
          .populate({ path: 'studentId', select: 'name schoolEmail classId' })
          .sort({ createdAt: 1 })
          .exec();
        for (const r of extra as any[]) {
          const sid = String(r.studentId?._id ?? r.studentId);
          if (seen.has(sid)) continue;
          seen.add(sid);
          fromMakeup.set(String(r._id), String(r.examId));
          results = [...results, r];
        }
      }
    }

    // A student who has not started the exam has no result row at all, so the
    // count of results is not the size of the class. Both numbers are returned
    // because the difference is exactly what the teacher is looking for.
    // A makeup is for the students picked for it, not the whole class.
    const enrolled = (exam as any).makeupOf
      ? ((exam as any).studentIds ?? []).length
      : await this.studentModel.countDocuments({ classId: { $in: exam.classIds } }).exec();

    // Each paper's answers, so the teacher can read what a student wrote —
    // her essay above all, which no score can stand in for. Never to a
    // student: this is the whole class's papers.
    const staff = user?.role !== 'STUDENT';
    const examShape: any = exam.toObject();

    return {
      message: 'تم استرجاع نتائج الامتحان بنجاح',
      data: {
        examId: exam._id,
        examType: exam.examType,
        totalGrade: exam.grade,
        enrolledCount: enrolled,
        startedCount: results.length,
        gradedCount: results.filter((r) => r.achievedGrade !== undefined && r.achievedGrade !== null).length,
        pendingReviewCount: results.filter((r: any) => r.submitted && r.status === 'pending_review').length,
        results: results.map((r: any) => ({
          studentId: r.studentId?._id ?? r.studentId,
          studentName: r.studentId?.name ?? null,
          schoolEmail: r.studentId?.schoolEmail ?? null,
          startedAt: r.startedAt,
          submitted: r.submitted,
          // null while the paper is still being sat.
          status: r.submitted ? r.status ?? 'graded' : null,
          // Essay answers in this paper still waiting for the teacher.
          pendingCount: (r.answers ?? []).filter(isPendingEssay).length,
          achievedGrade: r.achievedGrade ?? null,
          percentage: r.percentage ?? null,
          passed: r.passed ?? null,
          // Handed-in papers only: an open one has drafts, not answers. A
          // makeup paper is read against the makeup's own questions.
          answers: staff && r.submitted
            ? presentAnswers(makeupShape.get(fromMakeup.get(String(r._id)) ?? '') ?? examShape, r.answers ?? [])
            : [],
          // The makeup this paper was sat on; null for the exam's own.
          fromMakeup: fromMakeup.get(String(r._id)) ?? null,
        })),
      },
    };
  }

  async editStudentGrade(examId: string, studentId: string, achievedGrade: number, teacher: any) {
    validateObjectId(examId, 'معرف exam');
    validateObjectId(studentId, 'معرف student');

    const exam = await this.examModel.findById(examId).exec();
    if (!exam) throw new NotFoundException(`الامتحان ذو المعرف ${examId} غير موجود`);

    const student = await this.studentModel.findById(studentId).exec();
    if (!student) throw new NotFoundException(`الطالب غير موجود`);

    // She teaches this subject to this student's class. Teaching it to
    // another section is not enough — that student has her own teacher.
    const teacherClassIds = (
      await this.lectureModel
        .distinct('classId', {
          teacherId: new mongoose.Types.ObjectId(String(teacher.userId)),
          subjectOfferingId: exam.subjectOfferingId,
        })
        .exec()
    ).map(String);
    const studentClassIds = await this.studentClassResolver.resolveClassIds(studentId);
    if (!studentClassIds.some((id) => teacherClassIds.includes(String(id)))) {
      throw new ForbiddenException('ليس لديك صلاحية لتعديل درجات هذا الطالب في هذه المادة');
    }

    if (achievedGrade < 0 || achievedGrade > exam.grade) {
      throw new BadRequestException(`الدرجة يجب أن تكون بين 0 و ${exam.grade}`);
    }

    const result = await this.examResultModel.findOne({ examId, studentId });
    if (!result) throw new NotFoundException('لا توجد نتيجة لهذا الطالب في هذا الامتحان');

    const percentage = parseFloat(((achievedGrade / exam.grade) * 100).toFixed(2));
    const passed = percentage >= 50;

    // The whole-paper override also closes a paper waiting on an essay: the
    // teacher has given its mark. The essay answers stay unmarked (null).
    const wasPending = (result as any).status === 'pending_review';
    const updated = await this.examResultModel.findByIdAndUpdate(
      result._id,
      { achievedGrade, percentage, passed, status: 'graded' },
      { new: true },
    );
    // The student was told to wait for this mark; tell her it came.
    if (wasPending) await this.rules.notifyGraded(exam, studentId, updated.achievedGrade as number);

    return {
      message: 'تم تعديل درجة الطالب بنجاح',
      data: {
        studentId,
        examId,
        achievedGrade: updated.achievedGrade,
        maxGrade: exam.grade,
        percentage: updated.percentage,
        passed: updated.passed,
      },
    };
  }

  // ─────────────────────────────────────────── تصحيح الأسئلة المقالية
  /**
   * Who may mark this exam's essays, and whose answers they see: a teacher,
   * the students of the classes she teaches this subject to (the same rule
   * as editStudentGrade); the school's admins, everyone (null).
   */
  private async reviewScope(exam: any, user: any): Promise<Set<string> | null> {
    if (REVIEW_ADMIN_ROLES.includes(user?.role)) return null;
    if (user?.role !== 'TEACHER') {
      throw new ForbiddenException('تصحيح الأسئلة المقالية متاح لمعلمة المادة وإدارة المدرسة فقط');
    }
    const classIds = (
      await this.lectureModel
        .distinct('classId', {
          teacherId: new mongoose.Types.ObjectId(String(user.userId)),
          subjectOfferingId: exam.subjectOfferingId,
        })
        .exec()
    ).map(String);
    if (!classIds.length) {
      throw new ForbiddenException('ليس لديك صلاحية لتصحيح هذا الامتحان');
    }
    return new Set(classIds);
  }

  /** studentId → her current classes, read as editStudentGrade reads them. */
  private async classesOf(studentIds: string[]): Promise<Map<string, string[]>> {
    const unique = [...new Set(studentIds.map(String))];
    const entries = await Promise.all(
      unique.map(async (id) => [id, (await this.studentClassResolver.resolveClassIds(id)).map(String)] as const),
    );
    return new Map(entries);
  }

  private inScope(scope: Set<string> | null, classIds: string[] | undefined): boolean {
    return scope === null || (classIds ?? []).some((c) => scope.has(c));
  }

  /**
   * The essay answers of an exam, by question, with the model answer beside
   * them. `pending` (default) lists only those waiting for a mark.
   */
  async getReview(examId: string, status: string | undefined, user: any) {
    validateObjectId(examId, 'معرف exam');
    const which = status ?? 'pending';
    if (which !== 'pending' && which !== 'all') {
      throw new BadRequestException('status يجب أن يكون pending أو all');
    }
    const exam: any = await this.examModel
      .findById(examId)
      .select('_id grade subjectOfferingId classIds questions')
      .lean()
      .exec();
    if (!exam) throw new NotFoundException(`الامتحان ذو المعرف ${examId} غير موجود`);
    const scope = await this.reviewScope(exam, user);

    const results: any[] = await this.examResultModel
      .find({ examId: exam._id, submitted: true })
      .select('studentId status answers')
      .populate({ path: 'studentId', select: 'name' })
      .lean()
      .exec();
    const sid = (r: any) => String(r.studentId?._id ?? r.studentId);
    const classes = await this.classesOf(results.map(sid));
    const visible = results.filter((r) => this.inScope(scope, classes.get(sid(r))));

    const examClasses = new Set((exam.classIds ?? []).map(String));
    const classIds = [...new Set([...classes.values()].flat())]
      .filter((id) => mongoose.Types.ObjectId.isValid(id));
    const names = new Map(
      (
        await this.classModel.find({ _id: { $in: classIds } }).select('name').lean().exec()
      ).map((c: any) => [String(c._id), c.name]),
    );
    const classNameOf = (studentId: string) => {
      const mine = classes.get(studentId) ?? [];
      const id = mine.find((c) => examClasses.has(c)) ?? mine[0];
      return id ? names.get(id) ?? null : null;
    };

    const marks = effectiveMarks(exam);
    let pendingCount = 0;
    const questions = (exam.questions ?? [])
      .map((q: any, i: number) => ({ q, marks: marks[i] }))
      .filter(({ q }: any) => q.type === 'essay')
      .map(({ q, marks: m }: any) => {
        const answers: any[] = [];
        for (const r of visible) {
          const a = (r.answers ?? []).find((x: any) => String(x.questionId) === String(q._id));
          if (!a || a.type !== 'essay') continue;
          // A paper closed by the whole-paper override is not waiting on anyone.
          const pending = isPendingEssay(a) && r.status === 'pending_review';
          if (pending) pendingCount++;
          if (which === 'pending' && !pending) continue;
          answers.push({
            studentId: sid(r),
            studentName: r.studentId?.name ?? null,
            className: classNameOf(sid(r)),
            answer: a.studentAnswer ?? '',
            earned: a.earned ?? null,
            feedback: a.feedback ?? null,
            gradedAt: a.gradedAt ?? null,
          });
        }
        return {
          questionId: String(q._id),
          question: q.question,
          marks: round2(m),
          modelAnswer: q.modelAnswer ?? null,
          answers,
        };
      });

    return {
      message: 'تم استرجاع إجابات التصحيح',
      data: {
        examId: String(exam._id),
        grade: exam.grade,
        totalMarks: round2(marks.reduce((a, b) => a + b, 0)),
        pendingCount,
        questions,
      },
    };
  }

  /**
   * Mark essay answers — one save for a whole screen. Everything is checked
   * before anything is written. A paper whose last essay is marked becomes
   * graded, and the student is told, once.
   */
  async reviewAnswers(examId: string, dto: ReviewExamDto, user: any) {
    validateObjectId(examId, 'معرف exam');
    const exam: any = await this.examModel
      .findById(examId)
      .select('_id grade subjectOfferingId classIds questions')
      .lean()
      .exec();
    if (!exam) throw new NotFoundException(`الامتحان ذو المعرف ${examId} غير موجود`);
    const scope = await this.reviewScope(exam, user);

    const grades = dto?.grades ?? [];
    if (grades.length < 1 || grades.length > 500) {
      throw new BadRequestException('عدد الدرجات بين 1 و 500');
    }

    const marks = effectiveMarks(exam);
    const questionOf = new Map<string, { q: any; marks: number }>(
      (exam.questions ?? []).map((q: any, i: number) => [String(q._id), { q, marks: marks[i] }]),
    );
    const seen = new Set<string>();
    for (const g of grades) {
      const key = `${g.studentId}|${g.questionId}`;
      if (seen.has(key)) throw new BadRequestException('إجابة مكررة في الطلب نفسه');
      seen.add(key);
      const found = questionOf.get(String(g.questionId));
      if (!found) throw new BadRequestException('السؤال غير موجود في هذا الامتحان');
      if (found.q.type !== 'essay') {
        throw new BadRequestException('التصحيح اليدوي للأسئلة المقالية فقط');
      }
      const full = round2(found.marks);
      const earned = Number(g.earned);
      const isFull = Math.abs(earned - full) < 1e-9;
      if (!Number.isFinite(earned) || earned < 0 || earned > full + 1e-9 || !(isQuarter(earned) || isFull)) {
        throw new BadRequestException(`الدرجة يجب أن تكون من مضاعفات 0.25 بين 0 و ${full}`);
      }
    }

    const studentIds = [...new Set(grades.map((g) => String(g.studentId)))];
    const results: any[] = await this.examResultModel
      .find({ examId: exam._id, studentId: { $in: studentIds.map((id) => new mongoose.Types.ObjectId(id)) } })
      .select('_id studentId submitted status answers')
      .lean()
      .exec();
    const resultOf = new Map(results.map((r) => [String(r.studentId), r]));
    for (const g of grades) {
      const r = resultOf.get(String(g.studentId));
      if (!r || !r.submitted) {
        throw new BadRequestException('لا توجد إجابة مسلّمة لهذه الطالبة في هذا الامتحان');
      }
      if (!(r.answers ?? []).some((a: any) => String(a.questionId) === String(g.questionId) && a.type === 'essay')) {
        throw new BadRequestException('لا توجد إجابة لهذه الطالبة على هذا السؤال');
      }
    }
    const classes = await this.classesOf(studentIds);
    if (studentIds.some((id) => !this.inScope(scope, classes.get(id)))) {
      throw new ForbiddenException('ليس لديك صلاحية لتصحيح إجابات طالبة ليست في فصولك');
    }

    const now = new Date();
    const gradedBy = mongoose.Types.ObjectId.isValid(String(user?.userId))
      ? new mongoose.Types.ObjectId(String(user.userId))
      : null;
    const equalShare = !allMarksSet(exam.questions ?? []);
    const gradedNow: string[] = [];
    let updated = 0;

    for (const studentId of studentIds) {
      const result = resultOf.get(studentId);
      const mine = grades.filter((g) => String(g.studentId) === studentId);

      // Positional writes, one per answer: two teachers marking different
      // questions of the same paper at once do not overwrite each other.
      const set: Record<string, any> = {};
      const arrayFilters: any[] = [];
      mine.forEach((g, k) => {
        const full = questionOf.get(String(g.questionId))!.marks;
        const earned = Math.abs(Number(g.earned) - round2(full)) < 1e-9 ? full : Number(g.earned);
        set[`answers.$[a${k}].earned`] = earned;
        if (g.feedback !== undefined) set[`answers.$[a${k}].feedback`] = g.feedback ?? null;
        set[`answers.$[a${k}].gradedAt`] = now;
        set[`answers.$[a${k}].gradedBy`] = gradedBy;
        arrayFilters.push({ [`a${k}.questionId`]: String(g.questionId) });
      });
      await this.examResultModel.updateOne({ _id: result._id }, { $set: set }, { arrayFilters });
      updated += mine.length;

      // Re-read, then score from what is stored now.
      const fresh: any = await this.examResultModel.findById(result._id).select('status answers').lean().exec();
      const score = scorePaper(fresh.answers ?? [], exam.grade, equalShare);
      if (score.status !== 'graded') continue;
      const totals = { achievedGrade: score.achievedGrade, percentage: score.percentage, passed: score.passed };

      if (fresh.status === 'pending_review') {
        // Only the write that moves it out of pending tells the student.
        const moved = await this.examResultModel.updateOne(
          { _id: result._id, status: 'pending_review' },
          { $set: { status: 'graded', ...totals } },
        );
        if (moved.modifiedCount === 1) {
          gradedNow.push(studentId);
          await this.rules.notifyGraded(exam, studentId, score.achievedGrade as number);
          continue;
        }
      }
      // Already graded: re-marking recomputes the total, without a second notice.
      await this.examResultModel.updateOne({ _id: result._id }, { $set: totals });
    }

    const { data } = await this.getReview(examId, 'pending', user);
    return {
      message: 'تم حفظ التصحيح',
      data: { updated, gradedNow, pendingCount: data.pendingCount },
    };
  }
}
