import {
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import * as mongoose from 'mongoose';
import { CreateExamDto } from './dto/create-exam.dto';
import { UpdateExamDto } from './dto/update-exam.dto';
import { UpdateQuestionDto } from './dto/update-question.dto';
import { QuestionDto } from './dto/create-exam.dto';
import { GradesCriteria } from '../grades-criteria/schemas/grades-criteria.schema';
import { transformExamResponse } from './transforms/response.transform';
import { loadCurrentOffering } from '../subject-offerings/current-offering.util';
import { gradingSystemOf } from '../grade-register/grading-system.util';
import {
  DEFAULT_EXAM_GRADE,
  EXAM_PART,
  resolveAssessmentType,
} from '../grade-register/ministry-template';
import {
  assertMarksConsistent,
  normalizeQuestion,
} from './question-rules.util';
import { validateObjectId } from '../common/utils/object-id.util';
import { ExamRules, ExamsDeps } from './exam-rules';
import { ExamMakeupService } from './exam-makeup.service';

/** Setting an exam: creating, changing and deleting it, and editing its questions. */
export class ExamAuthoringService {
  constructor(
    private readonly deps: () => ExamsDeps,
    private readonly rules: ExamRules,
    private readonly makeup: ExamMakeupService,
  ) {}

  private get examModel() {
    return this.deps().examModel;
  }

  private get gradesCriteriaModel() {
    return this.deps().gradesCriteriaModel;
  }

  private get classModel() {
    return this.deps().classModel;
  }

  private get examResultModel() {
    return this.deps().examResultModel;
  }

  private get subjectOfferingModel() {
    return this.deps().subjectOfferingModel;
  }

  private get academicYearModel() {
    return this.deps().academicYearModel;
  }

  async create(createExamDto: CreateExamDto, user: any, generatedFromPreparation?: string) {

    const { subjectOfferingId, examType, startDate, endDate, duration } = createExamDto;
    let { classIds } = createExamDto;

    if (new Date(endDate) <= new Date(startDate)) {
      throw new BadRequestException('تاريخ انتهاء الامتحان يجب أن يكون بعد تاريخ البداية');
    }

    if (!createExamDto.questions || createExamDto.questions.length === 0) {
      throw new BadRequestException('يجب أن يحتوي الامتحان على سؤال واحد على الأقل');
    }

    // Each question against its type; true/false gets its two fixed options.
    const questions = this.rules.normalizeQuestions(createExamDto.questions);

    validateObjectId(subjectOfferingId, 'معرف subjectOffering');

    // Exams are set by the teacher who gives them. This is enforced here rather
    // than through permissions because OWNER and SUPERVISOR log in with ['*'],
    // which CASL expands to can('manage','all') — it bypasses every
    // @CheckAbilities, so the stored `exams.add: false` on those roles never
    // takes effect.
    //
    // It is also what keeps createdBy honest: the field is declared
    // ref: 'Teacher', so an admin-authored exam stored an id that resolves to
    // nothing — every populate returned null and the exam never appeared in
    // GET /exams/teacher/me for the teacher who actually gives it.
    if (user?.role !== 'TEACHER') {
      throw new ForbiddenException(
        'إنشاء الامتحانات متاح للمعلمين فقط — الامتحان يُنسب للمعلم الذي يقوم بتدريس الحصة',
      );
    }

    await loadCurrentOffering(this.subjectOfferingModel, this.academicYearModel, subjectOfferingId);

    if (examType === 'final') {
      // Whatever classes were picked, the final is the whole grade's.
      classIds = await this.rules.finalExamClassIds(user.userId, subjectOfferingId);
    } else {
      // Verify the teacher actually teaches these classes with this subject offering
      await this.rules.verifyTeacherClassAccess(
        user.userId,
        classIds,
        subjectOfferingId,
      );
    }

    if (generatedFromPreparation) {
      validateObjectId(generatedFromPreparation, 'معرف preparation');
      const existing = await this.examModel.findOne({ generatedFromPreparation }).exec();
      if (existing) {
        if (String(existing.createdBy) !== String(user.userId) ||
            String(existing.subjectOfferingId) !== subjectOfferingId ||
            !classIds.every((id) => existing.classIds.some((c) => String(c) === id))) {
          throw new ForbiddenException('الامتحان المولّد لا يطابق المعلم أو مادة وفصل التحضير');
        }
        return transformExamResponse(existing);
      }
    }

    for (const classId of classIds) {
      validateObjectId(classId, 'معرف class');
      const classExists = await this.classModel.findById(classId);
      if (!classExists) {
        throw new NotFoundException(`الفصل ذو المعرف ${classId} غير موجود`);
      }
    }

    const offering: any = await this.subjectOfferingModel
      .findById(subjectOfferingId)
      .populate('subjectId', 'assessmentType')
      .lean()
      .exec();
    const ministry = (await gradingSystemOf(this.examModel.db)) === 'ministry';

    let gradesCriteria: GradesCriteria | null = null;
    let calculatedGrade: number;
    if (ministry) {
      // The ministry template has no «معايير الدرجات»: an exam is out of what
      // the teacher sets (or a default), and the annual register turns it
      // into its part. No count limit — every quiz counts.
      const assessment = resolveAssessmentType(offering);
      if (examType === 'final' && assessment !== 'final_exam') {
        throw new BadRequestException(
          assessment === 'continuous'
            ? 'هذه المادة تقويم مستمر ولا يوجد لها اختبار نهاية فترة'
            : 'لم يُحدَّد نوع التقويم لهذه المادة؛ يحدده مالك المدرسة (مستمر أو ختامي)',
        );
      }
      if (!EXAM_PART[examType]) {
        throw new BadRequestException(`نوع الامتحان '${examType}' غير مستخدم في نظام درجات الوزارة`);
      }
      calculatedGrade =
        createExamDto.grade ?? (examType === 'final' ? DEFAULT_EXAM_GRADE.final : DEFAULT_EXAM_GRADE.other);
    } else {
      gradesCriteria = await this.gradesCriteriaModel.findOne({
        subjectOfferingId: new mongoose.Types.ObjectId(subjectOfferingId),
      }).exec();

      // This used to invent a criteria (40/20/10/15/15) and persist it whenever a
      // teacher created the first exam for a subject that had none. That silently
      // handed the weight distribution — school policy — to whichever teacher
      // happened to act first, and it stayed the subject's official distribution
      // for the rest of the year with the admin never asked and never told.
      //
      // It also reopened the hole that @CheckAbilities on POST /gradesCriteria
      // closes: locking the front door means nothing while this writes the same
      // document through a side one. Refuse, and name what is missing.
      if (!gradesCriteria) {
        throw new BadRequestException(
          'لا يوجد توزيع درجات لهذه المادة. يجب على إدارة المدرسة تحديد توزيع الدرجات قبل إنشاء الامتحانات.',
        );
      }

      const validExamTypes = {
        final: gradesCriteria.final,
        assignment: gradesCriteria.assignments,
        project: gradesCriteria.projects,
        activity: gradesCriteria.activities,
        quiz: gradesCriteria.quizzes,
      };

      if (!validExamTypes[examType] || validExamTypes[examType] === 0) {
        throw new BadRequestException(
          `نوع الامتحان '${examType}' غير مكون في معايير التقييم (الوزن 0 أو غير محدد)`
        );
      }

      // Auto-calculate grade based on count
      switch (examType) {
        case 'quiz':
          calculatedGrade = gradesCriteria.quizzes / ((gradesCriteria as any).quizzesCount || 1);
          break;
        case 'assignment':
          calculatedGrade = gradesCriteria.assignments / ((gradesCriteria as any).assignmentsCount || 1);
          break;
        case 'activity':
          calculatedGrade = gradesCriteria.activities;
          break;
        case 'final':
          calculatedGrade = gradesCriteria.final;
          break;
        default:
          calculatedGrade = 0;
      }
    }

    if (examType === 'final') {
      const existingExam = await this.examModel.findOne({
        examType: 'final',
        makeupOf: null,
        $or: [
          { subjectOfferingId: new mongoose.Types.ObjectId(subjectOfferingId) },
          ...(gradesCriteria ? [{ gradesCriteriaId: gradesCriteria._id }] : []),
        ],
      });

      if (existingExam) {
        throw new BadRequestException(
          'يوجد امتحان نهائي لهذه المادة في هذا الصف لهذا الفصل الدراسي، ويمكن لمعلمات المادة تعديله',
        );
      }
    }

    if (gradesCriteria) {
      await this.rules.assertWithinCount(gradesCriteria, subjectOfferingId, examType, classIds);
    }

    const fields = {
       gradesCriteriaId: gradesCriteria?._id ?? null,
       subjectOfferingId: new mongoose.Types.ObjectId(subjectOfferingId),
       classIds,
       examType,
       grade: calculatedGrade,
       startDate,
       endDate,
       duration,
       questions,
       createdBy: user.userId,
    };
    // Same creation rules as the dashboard, with an internal idempotency key.
    let exam;
    if (generatedFromPreparation) {
      try {
        exam = await this.examModel.findOneAndUpdate({ generatedFromPreparation },
          { $setOnInsert: { ...fields, generatedFromPreparation } },
          { upsert: true, new: true, runValidators: true }).exec();
      } catch (error: any) {
        if (error?.code !== 11000) throw error;
        exam = await this.examModel.findOne({ generatedFromPreparation }).exec();
        if (!exam) throw error;
      }
    } else exam = await this.examModel.create(fields);

    await exam.populate([
      ExamRules.GRADES_CRITERIA_POPULATE,
      { path: 'classIds', select: ExamRules.CLASS_FIELDS_GENDER }
    ]);
    return transformExamResponse(exam);
  }

  async update(id: string, updateExamDto: UpdateExamDto, user?: any) {
    validateObjectId(id, 'معرف exam');

    const existingExam = await this.examModel.findById(id);
    if (!existingExam) {
      throw new NotFoundException(`الامتحان ذو المعرف ${id} غير موجود`);
    }

    await this.rules.assertTeacherMayManage(existingExam, user);
    if (updateExamDto.studentIds !== undefined && !existingExam.makeupOf) {
      throw new BadRequestException('الطالبات يُحدَّدن في الاختبار البديل فقط؛ الاختبار العادي لفصوله كاملة');
    }
    if (updateExamDto.questions) {
      await this.rules.assertQuestionsOpen(existingExam._id);
      if (updateExamDto.questions.length === 0) {
        throw new BadRequestException('يجب أن يحتوي الامتحان على سؤال واحد على الأقل');
      }
      // The same rules as creating: this route must not be a way around them.
      updateExamDto.questions = this.rules.normalizeQuestions(updateExamDto.questions);
    }

    if (existingExam.makeupOf) {
      return this.makeup.updateMakeup(existingExam, updateExamDto, user);
    }

    // A final stays the whole grade's, for the subject it was set for. Its
    // type cannot be changed into or out of «final» either: that would
    // silently re-scope it to one teacher's classes, or to everybody's.
    if (existingExam.examType === 'final' || updateExamDto.examType === 'final') {
      if (updateExamDto.examType && updateExamDto.examType !== existingExam.examType) {
        throw new BadRequestException('لا يمكن تغيير نوع الامتحان من نهائي أو إليه؛ احذفه وأنشئ امتحانًا جديدًا');
      }
      delete updateExamDto.classIds;
      delete updateExamDto.subjectOfferingId;
    }

    if (updateExamDto.classIds) {
      for (const classId of updateExamDto.classIds) {
        validateObjectId(classId, 'معرف class');
        const classExists = await this.classModel.findById(classId);
        if (!classExists) {
          throw new NotFoundException(`الفصل ذو المعرف ${classId} غير موجود`);
        }
      }
    }

    if (updateExamDto.subjectOfferingId) {
      validateObjectId(updateExamDto.subjectOfferingId, 'معرف subjectOffering');
      const gradesCriteria = await this.gradesCriteriaModel.findOne({
        subjectOfferingId: new mongoose.Types.ObjectId(updateExamDto.subjectOfferingId),
      }).exec();

      if (gradesCriteria) {
        updateExamDto['gradesCriteriaId'] = gradesCriteria._id;
      }
    }

    const updatedExam = await this.examModel.findByIdAndUpdate(
      id,
      updateExamDto,
      { new: true, runValidators: true }
    )
    await updatedExam.populate([
      ExamRules.GRADES_CRITERIA_POPULATE,
      { path: 'classIds', select: ExamRules.CLASS_FIELDS_GENDER }
    ]);

    return transformExamResponse(updatedExam);
  }

  async remove(id: string, user?: any) {
    validateObjectId(id, 'معرف exam');

    const exam = await this.examModel.findById(id);
    if (!exam) {
      throw new NotFoundException(`الامتحان ذو المعرف ${id} غير موجود`);
    }

    await this.rules.assertTeacherMayManage(exam, user);

    // Its results are the students' marks. Deleting the exam took them out
    // of the term grade without a word, and nothing could bring them back.
    if (await this.examResultModel.exists({ examId: exam._id })) {
      throw new BadRequestException('لا يمكن حذف امتحان بدأه الطلاب؛ درجاتهم محفوظة عليه');
    }
    // Its makeups' marks count as its own; without it they would hang on nothing.
    if (await this.examModel.exists({ makeupOf: exam._id })) {
      throw new BadRequestException('لهذا الاختبار اختبار بديل؛ احذف الاختبار البديل أولًا');
    }

    await this.examModel.findByIdAndDelete(id);

    return {
      message: `تم حذف الامتحان ذو المعرف ${id} بنجاح`,
      data: transformExamResponse(exam)
    };
  }

  /** The question routes answer to the same owner rule as the exam itself. */
  private async assertMayEditQuestions(examId: string, user: any): Promise<void> {
    const exam = await this.examModel.findById(examId).select('createdBy examType subjectOfferingId').exec();
    if (!exam) {
      throw new NotFoundException('الامتحان غير موجود');
    }
    await this.rules.assertTeacherMayManage(exam, user);
    await this.rules.assertQuestionsOpen(exam._id);
  }

  async updateQuestion(examId: string, questionId: string, updateQuestionDto: UpdateQuestionDto, user?: any) {
    validateObjectId(examId, 'معرف exam');
    validateObjectId(questionId, 'معرف question');
    await this.assertMayEditQuestions(examId, user);

    // The question after the change is checked whole, against its (possibly
    // new) type, and against the others for marks — so a field changed alone
    // cannot leave it half one type and half another.
    const current: any = await this.examModel.findById(examId).select('questions').lean().exec();
    const index = (current?.questions ?? []).findIndex((q: any) => String(q._id) === String(questionId));
    if (index < 0) {
      throw new NotFoundException('الامتحان أو السؤال غير موجود');
    }
    const before = current.questions[index];
    const merged: any = { ...before, type: before.type ?? 'mcq' };
    for (const key of ['type', 'question', 'options', 'correctAnswer', 'modelAnswer', 'marks'] as const) {
      if (updateQuestionDto[key] !== undefined) merged[key] = updateQuestionDto[key];
    }
    // Switching to an essay drops what an essay cannot have, rather than
    // making the client send empties for fields it never meant to keep.
    if (updateQuestionDto.type === 'essay') {
      if (updateQuestionDto.options === undefined) merged.options = [];
      if (updateQuestionDto.correctAnswer === undefined) merged.correctAnswer = null;
    } else if (updateQuestionDto.type && updateQuestionDto.modelAnswer === undefined) {
      merged.modelAnswer = null;
    }
    const normalized = normalizeQuestion(merged, `السؤال ${index + 1}`);
    assertMarksConsistent(
      current.questions.map((q: any, i: number) => (i === index ? normalized : q)),
    );

    const updateFields = {};
    for (const [key, value] of Object.entries(normalized)) {
      updateFields[`questions.$.${key}`] = value;
    }

    const result = await this.examModel.updateOne(
      { _id: examId, 'questions._id': questionId },
      { $set: updateFields }
    );

    if (result.matchedCount === 0) {
      throw new NotFoundException('الامتحان أو السؤال غير موجود');
    }

    const exam = await this.examModel
      .findById(examId)
      .populate(ExamRules.GRADES_CRITERIA_POPULATE)
      .populate({ path: 'classIds', select: ExamRules.CLASS_FIELDS_GENDER });
    return transformExamResponse(exam);
  }

  async deleteQuestion(examId: string, questionId: string, user?: any) {
    validateObjectId(examId, 'معرف exam');
    validateObjectId(questionId, 'معرف question');
    await this.assertMayEditQuestions(examId, user);

    const result = await this.examModel.updateOne(
      { _id: examId },
      { $pull: { questions: { _id: questionId } } }
    );

    if (result.matchedCount === 0) {
      throw new NotFoundException('الامتحان غير موجود');
    }

    const exam = await this.examModel
      .findById(examId)
      .populate(ExamRules.GRADES_CRITERIA_POPULATE)
      .populate({ path: 'classIds', select: ExamRules.CLASS_FIELDS_GENDER });
    return transformExamResponse(exam);
  }

  async addQuestion(examId: string, questionDto: QuestionDto, user?: any) {
    validateObjectId(examId, 'معرف exam');
    await this.assertMayEditQuestions(examId, user);

    const current: any = await this.examModel.findById(examId).select('questions').lean().exec();
    const normalized = normalizeQuestion(questionDto, `السؤال ${(current?.questions?.length ?? 0) + 1}`);
    assertMarksConsistent([...(current?.questions ?? []), normalized]);

    const result = await this.examModel.updateOne(
      { _id: examId },
      { $push: { questions: normalized } }
    );

    if (result.matchedCount === 0) {
      throw new NotFoundException('الامتحان غير موجود');
    }

    const exam = await this.examModel
      .findById(examId)
      .populate(ExamRules.GRADES_CRITERIA_POPULATE)
      .populate({ path: 'classIds', select: ExamRules.CLASS_FIELDS_GENDER });
    return transformExamResponse(exam);
  }
}
