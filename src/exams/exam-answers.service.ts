import { NotFoundException, BadRequestException } from '@nestjs/common';
import * as mongoose from 'mongoose';
import { SubmitAnswersDto } from './dto/submit-answers.dto';
import { presentAnswers } from './question-rules.util';
import { validateObjectId } from '../common/utils/object-id.util';
import { ExamRules, ExamsDeps } from './exam-rules';

/** A student sitting an exam: starting it, saving and submitting answers, her result, and closing papers whose time ran out. */
export class ExamAnswersService {
  constructor(
    private readonly deps: () => ExamsDeps,
    private readonly rules: ExamRules,
  ) {}

  private get examModel() {
    return this.deps().examModel;
  }

  private get examResultModel() {
    return this.deps().examResultModel;
  }

  private get logger() {
    return this.deps().logger;
  }

  private sweeping = false;

  /**
   * Every few minutes, mark the papers whose time ran out unsubmitted. Results
   * carry no school, so exams are read across schools here; marking needs
   * nothing but the exam and the session.
   */
  async sweepExpiredSessions(now: number = Date.now()): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    let closed = 0;
    try {
      const open = await this.examResultModel
        .find({ submitted: { $ne: true } })
        .select('_id examId startedAt submitted draftAnswers')
        .lean()
        .exec();
      if (!open.length) return 0;
      const exams = await this.examModel
        .find({ _id: { $in: [...new Set(open.map((r: any) => String(r.examId)))] } })
        .select('_id grade duration endDate questions')
        .setOptions({ skipTenantScope: true } as any)
        .lean()
        .exec();
      const byId = new Map(exams.map((e: any) => [String(e._id), e]));
      for (const session of open) {
        const exam = byId.get(String((session as any).examId));
        if (!exam || !ExamRules.expired(session, exam, now)) continue;
        try {
          await this.rules.finalizeSession(session, exam);
          closed++;
        } catch (error: any) {
          this.logger.error(`Auto-submit failed for result ${(session as any)._id}: ${error?.message}`);
        }
      }
    } finally {
      this.sweeping = false;
    }
    return closed;
  }

  /**
   * Save the student's answers so far. Called as she answers; replaces what
   * was saved. Marked only if her time runs out before she submits.
   */
  async saveAnswers(examId: string, submitAnswersDto: SubmitAnswersDto, user: any) {
    validateObjectId(examId, 'معرف exam');
    const exam = await this.examModel.findById(examId).exec();
    if (!exam) {
      throw new NotFoundException(`الامتحان ذو المعرف ${examId} غير موجود`);
    }
    await this.rules.assertStudentMaySit(exam, user);

    const session = await this.examResultModel.findOne({ examId, studentId: user.userId });
    if (!session) {
      throw new BadRequestException('يجب بدء الامتحان أولاً قبل حفظ الإجابات');
    }
    if (session.submitted) {
      throw new BadRequestException('لقد أديت هذا الامتحان من قبل');
    }
    if (ExamRules.expired(session, exam)) {
      await this.rules.finalizeSession(session, exam);
      throw new BadRequestException('انتهى وقت الامتحان، وسُلّمت إجاباتك المحفوظة');
    }

    const known = new Set(exam.questions.map((q: any) => q._id.toString()));
    const seen = new Set<string>();
    const draft = (submitAnswersDto.answers ?? [])
      .filter((a) => {
        const id = String(a.questionId);
        if (!known.has(id) || seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .map((a) => ({ questionId: String(a.questionId), answer: String(a.answer ?? '') }));

    await this.examResultModel.updateOne(
      { _id: session._id, submitted: { $ne: true } },
      { draftAnswers: draft },
    );

    return {
      message: 'تم حفظ الإجابات',
      data: {
        savedAnswers: draft.length,
        remainingSeconds: Math.max(0, Math.floor((ExamRules.deadline(session, exam) - Date.now()) / 1000)),
      },
    };
  }

  async startExam(examId: string, user: any) {
    validateObjectId(examId, 'معرف exam');

    const exam = await this.examModel.findById(examId).exec();
    if (!exam) {
      throw new NotFoundException(`الامتحان ذو المعرف ${examId} غير موجود`);
    }
    await this.rules.assertStudentMaySit(exam, user);

    const now = new Date();
    if (now < (exam as any).startDate) {
      throw new BadRequestException('لم يبدأ وقت الامتحان بعد');
    }

    const existing = await this.examResultModel.findOne({ examId, studentId: user.userId });
    if (existing?.submitted) {
      throw new BadRequestException('لقد أديت هذا الامتحان من قبل');
    }

    // Reopened after her time or the window ran out: what she saved is
    // marked now, rather than leaving the paper open until the sweep.
    if (existing && ExamRules.expired(existing, exam, now.getTime())) {
      await this.rules.finalizeSession(existing, exam);
      throw new BadRequestException('انتهى وقت الامتحان، وسُلّمت إجاباتك المحفوظة');
    }
    if (now > (exam as any).endDate) {
      throw new BadRequestException('انتهى وقت الامتحان');
    }

    const session =
      existing ??
      (await this.examResultModel.create({
        examId,
        studentId: user.userId,
        startedAt: now,
        submitted: false,
      }));
    const startedAt: Date = session.startedAt;
    // Counted from when she first opened it, not from now, and never past
    // the exam's own end: a paper reopened after the app closed shows the
    // time actually left, not the whole duration again.
    const remainingSeconds = Math.max(
      0,
      Math.floor((ExamRules.deadline(session, exam) - now.getTime()) / 1000),
    );

    // No answer key and no model answer.
    const questions = this.rules.forStudent(exam);

    return {
      message: existing ? 'الامتحان قيد التقدم بالفعل' : 'تم بدء الامتحان بنجاح',
      data: {
        startedAt,
        remainingSeconds,
        duration: (exam as any).duration,
        exam: {
          _id: exam._id,
          examType: exam.examType,
          grade: exam.grade,
          questions,
        },
        // What she saved before the app closed, to put back on screen.
        savedAnswers: (existing?.draftAnswers ?? []).map((a: any) => ({
          questionId: a.questionId,
          answer: a.answer,
        })),
      },
    };
  }

  async gradeExam(examId: string, submitAnswersDto: SubmitAnswersDto, user: any) {
    validateObjectId(examId, 'معرف exam');

    const exam = await this.examModel
      .findById(examId)
      .populate('gradesCriteriaId')
      .exec();

    if (!exam) {
      throw new NotFoundException(`الامتحان ذو المعرف ${examId} غير موجود`);
    }
    await this.rules.assertStudentMaySit(exam, user);

    const now = new Date();
    if (now < (exam as any).startDate) {
      throw new BadRequestException('لم يبدأ وقت الامتحان بعد');
    }

    const session = await this.examResultModel.findOne({ examId, studentId: user.userId });

    if (!session) {
      throw new BadRequestException('يجب بدء الامتحان أولاً قبل تقديم الإجابات');
    }
    if (session.submitted) {
      throw new BadRequestException('لقد أديت هذا الامتحان من قبل');
    }

    // Past her time or the window, with grace: what she saved is marked
    // instead, so a paper that arrives too late is not simply a zero.
    if (ExamRules.expired(session, exam, now.getTime())) {
      await this.rules.finalizeSession(session, exam);
      throw new BadRequestException('انتهى وقت الامتحان، وسُلّمت إجاباتك المحفوظة');
    }

    const totalQuestions = exam.questions.length;
    if (totalQuestions === 0) {
      throw new BadRequestException('هذا الامتحان لا يحتوي على أسئلة');
    }

    const { answers } = submitAnswersDto;
    const marked = this.rules.markPaper(exam, answers, true);
    const results = marked.results;
    const correctAnswersCount = marked.correct;
    const maxGrade = exam.grade;

    // Conditional on submitted: false, so two submissions racing each other
    // cannot both be accepted, the second overwriting the first.
    const saved = await this.examResultModel.findOneAndUpdate(
      { _id: session._id, submitted: { $ne: true } },
      {
        submitted: true,
        status: marked.status,
        achievedGrade: marked.achievedGrade,
        percentage: marked.percentage,
        passed: marked.passed,
        answers: results,
      },
    );
    if (!saved) {
      throw new BadRequestException('لقد أديت هذا الامتحان من قبل');
    }

    const answered = results.filter((r) => r.studentAnswer.trim() !== '').length;

    // An essay waits for the teacher: no score now, not even a partial one —
    // it would read as final.
    if (marked.status === 'pending_review') {
      return {
        message: 'تم التسليم، وستظهر النتيجة بعد تصحيح المعلمة',
        examId: exam._id,
        examType: exam.examType,
        status: marked.status,
        totalQuestions,
        answeredQuestions: answered,
        maxGrade,
        achievedGrade: null,
        percentage: null,
        passed: null,
        results: [],
      };
    }

    return {
      examId: exam._id,
      examType: exam.examType,
      status: marked.status,
      totalQuestions: totalQuestions,
      answeredQuestions: answered,
      correctAnswers: correctAnswersCount,
      incorrectAnswers: totalQuestions - correctAnswersCount,
      percentage: marked.percentage,
      maxGrade: maxGrade,
      achievedGrade: marked.achievedGrade,
      results: presentAnswers(exam as any, results),
      passed: marked.passed,
    };
  }

  /**
   * The caller's own result for one exam.
   *
   * Grading answered with the full breakdown, but only once, in the reply to
   * the submission — reopening a finished exam had nothing to read, and the
   * app was asking GET /exams/:examId/grade, a route that never existed. So a
   * student could sit an exam and never see the mark again.
   *
   * `answers` is empty for anything submitted before the schema kept them;
   * the score is still exact, since it was always stored.
   */
  async getMyResult(examId: string, user: any) {
    validateObjectId(examId, 'معرف exam');

    const exam = await this.examModel
      .findById(examId)
      .select('_id examType grade questions duration endDate')
      .exec();
    if (!exam) {
      throw new NotFoundException(`الامتحان ذو المعرف ${examId} غير موجود`);
    }

    let result = await this.examResultModel
      .findOne({
        examId: new mongoose.Types.ObjectId(examId),
        studentId: new mongoose.Types.ObjectId(String(user.userId)),
      })
      .exec();

    if (!result) {
      throw new NotFoundException('لم تقم بدخول هذا الامتحان');
    }
    if (!result.submitted && ExamRules.expired(result, exam)) {
      await this.rules.finalizeSession(result, exam);
      result = await this.examResultModel.findById(result._id).exec();
    }
    if (!result.submitted) {
      throw new BadRequestException('لم تقم بتسليم هذا الامتحان بعد');
    }

    const totalQuestions = exam.questions?.length ?? 0;
    const submittedAt = (result as any).updatedAt ?? null;

    // Waiting for the teacher: no answers and no partial score — it would
    // read as a final grade when it is not one.
    if ((result as any).status === 'pending_review') {
      return {
        message: 'تم التسليم، وستظهر النتيجة بعد تصحيح المعلمة',
        data: {
          examId: exam._id,
          examType: (exam as any).examType,
          status: 'pending_review',
          submittedAt,
          totalQuestions,
          maxGrade: (exam as any).grade,
          achievedGrade: null,
          percentage: null,
          passed: null,
          results: [],
        },
      };
    }

    const answers = result.answers ?? [];
    // Older rows kept no answers, so the count has to come back out of the
    // percentage that was stored alongside the grade.
    const correctAnswers = answers.length
      ? answers.filter((a) => a.isCorrect).length
      : Math.round(((result.percentage ?? 0) / 100) * totalQuestions);
    // Rows since question types hold every question, answered or not.
    const answeredQuestions = answers.some((a: any) => a.type)
      ? answers.filter((a: any) => String(a.studentAnswer ?? '').trim() !== '').length
      : answers.length;

    return {
      message: 'تم استرجاع نتيجة الامتحان بنجاح',
      data: {
        examId: exam._id,
        examType: (exam as any).examType,
        status: 'graded',
        totalQuestions,
        answeredQuestions,
        correctAnswers,
        incorrectAnswers: totalQuestions - correctAnswers,
        percentage: result.percentage ?? 0,
        maxGrade: (exam as any).grade,
        achievedGrade: result.achievedGrade ?? 0,
        passed: result.passed ?? false,
        submittedAt,
        // Her mark and the teacher's note on each; the model answer on an
        // essay; the correct answer only where there is one.
        results: presentAnswers(exam as any, answers),
      },
    };
  }
}
