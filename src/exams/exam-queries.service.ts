import { NotFoundException, ForbiddenException } from '@nestjs/common';
import * as mongoose from 'mongoose';
import { transformExamResponse } from './transforms/response.transform';
import { PaginationDto } from '../pagination/dto/pagination.dto';
import { getPagination } from '../pagination/common/paginationUtils';
import { scopedOfferingIds } from '../terms/current-scope.util';
import { validateObjectId } from '../common/utils/object-id.util';
import { ExamRules, ExamsDeps } from './exam-rules';

/** Reading exams: the student's list, the filtered list and one exam. */
export class ExamQueriesService {
  constructor(
    private readonly deps: () => ExamsDeps,
    private readonly rules: ExamRules,
  ) {}

  private get examModel() {
    return this.deps().examModel;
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

  async getMyExams(studentId: string, filters: any = {}, pagination: PaginationDto = {}) {
    const student = await this.studentModel.findById(studentId).select('classId').exec();

    if (!student) {
      throw new NotFoundException(`الطالب غير موجود`);
    }

    // The student's CURRENT class only. This used to union every enrollment
    // the student had ever had with student.classId, so anyone who had been
    // promoted saw their previous grade's content alongside this year's.
    const classIdsSet = new Set<string>(
      await this.studentClassResolver.resolveClassIds(studentId),
    );

    if (classIdsSet.size === 0) {
      return {
        data: [],
        totalDocs: 0,
        totalPages: 0,
      };
    }

    const studentClassObjectIds = Array.from(classIdsSet).map(
      (id) => new mongoose.Types.ObjectId(id),
    );

    const me = new mongoose.Types.ObjectId(String(studentId));
    // Her classes' exams, and only the makeups set for her — a makeup is
    // invisible to the rest of the class.
    const query: any = {
      $or: [
        { classIds: { $in: studentClassObjectIds }, makeupOf: null },
        { makeupOf: { $ne: null }, studentIds: me },
      ],
    };

    const allowedFilters: Record<string, 'string' | 'objectId'> = {
      examType: 'string',
      subjectOfferingId: 'objectId',
      gradesCriteriaId: 'objectId',
    };

    for (const [key, value] of Object.entries(filters)) {
      if (value === undefined || value === null || value === '') continue;
      if (key === 'status') continue;
      if (!(key in allowedFilters)) continue;

      const stringValue = String(value);

      if (allowedFilters[key] === 'objectId') {
        query[key] = new mongoose.Types.ObjectId(stringValue);
      } else {
        query[key] = stringValue;
      }
    }

    const now = new Date();
    if (filters.status === 'upcoming') {
      query.startDate = { $gt: now };
    } else if (filters.status === 'available') {
      query.startDate = { $lte: now };
      query.endDate = { $gte: now };
    } else if (filters.status === 'expired') {
      query.endDate = { $lt: now };
    }

    const total = await this.examModel.countDocuments(query).exec();
    const paginationMeta = getPagination(pagination.page, pagination.limit, total);
    const isPaginationRequested = pagination.page !== undefined || pagination.limit !== undefined;

    let examsQuery = this.examModel
      .find(query)
      .sort({ createdAt: -1 })
      .populate(ExamRules.GRADES_CRITERIA_POPULATE)
      .populate(ExamRules.SUBJECT_OFFERING_POPULATE)
      .populate({ path: 'classIds', select: ExamRules.CLASS_FIELDS_GENDER });

    if (isPaginationRequested) {
      examsQuery = examsQuery.skip(paginationMeta.skip).limit(paginationMeta.limit);
    }

    const exams = await examsQuery.exec();

    const examIds = exams.map(e => e._id);
    const takenResults = await this.examResultModel
      .find({ studentId, examId: { $in: examIds }, submitted: true })
      .select('examId')
      .exec();
    const takenExamIds = new Set(takenResults.map(r => r.examId.toString()));

    // «لديك اختبار بديل» on an original she has a makeup of.
    const originalIds = exams.filter((e: any) => !e.makeupOf).map((e) => e._id);
    const myMakeups: any[] = originalIds.length
      ? await this.examModel
          .find({ makeupOf: { $in: originalIds }, studentIds: me })
          .select('_id makeupOf createdAt')
          .sort({ createdAt: 1 })
          .lean()
          .exec()
      : [];
    const makeupFor = new Map(myMakeups.map((x) => [String(x.makeupOf), String(x._id)]));

    const data = exams.map(e => {
      const base: any = transformExamResponse(e);
      // Who else the makeup is for is not hers to read.
      delete base.studentIds;
      const isMakeup = !!(e as any).makeupOf;
      const start: Date = (e as any).startDate;
      const end: Date = (e as any).endDate;

      let status: 'upcoming' | 'available' | 'expired';
      if (now < start) status = 'upcoming';
      else if (now > end) status = 'expired';
      else status = 'available';

      return {
        ...base,
        // No answer key and no model answer, ever, before the paper is graded.
        questions: this.rules.forStudent(base),
        status,
        hasTaken: takenExamIds.has(e._id.toString()),
        isMakeup,
        makeupOf: isMakeup ? String((e as any).makeupOf) : null,
        makeupExamId: isMakeup ? null : makeupFor.get(String(e._id)) ?? null,
      };
    });

    if (isPaginationRequested) {
      return {
        message: 'تم استرجاع امتحانات الطالب بنجاح',
        data,
        totalDocs: paginationMeta.total,
        totalPages: paginationMeta.totalPages,
      };
    }

    return {
      message: 'تم استرجاع امتحانات الطالب بنجاح',
      data,
    };
  }

  async filtering(filters: any, pagination: PaginationDto = {},user : any) {
    const query: any = {};
    // Never a field on the exam: it picks which year's offerings to list.
    const academicYearId = filters.academicYearId;
    delete filters.academicYearId;

    const exactMatchFields = ['examType', 'gradesCriteriaId', 'classIds', 'subjectOfferingId'];

    for (const [key, value] of Object.entries(filters)) {
      if (value === undefined || value === null || value === '') continue;
      if (key === 'page' || key === 'limit') continue;

      const stringValue = String(value);

      if (exactMatchFields.includes(key)) {
        if (key === 'classIds') {
          query[key] = { $in: [new mongoose.Types.ObjectId(stringValue)] };
        } else if (key === 'gradesCriteriaId' || key === 'subjectOfferingId') {
          query[key] = new mongoose.Types.ObjectId(stringValue);
        } else {
          query[key] = stringValue;
        }
      } else {
        query[key] = stringValue;
      }
    }
    if (user.role === 'TEACHER') {
      // Her own exams, and the final of every subject she teaches — it is
      // shared with the other teachers of that subject in the grade.
      const offerings = await this.lectureModel
        .distinct('subjectOfferingId', { teacherId: new mongoose.Types.ObjectId(String(user.userId)) })
        .exec();
      query.$or = [
        { createdBy: new mongoose.Types.ObjectId(String(user.userId)) },
        { examType: 'final', subjectOfferingId: { $in: offerings } },
      ];
    }
    // A teacher's list is this year's unless a subject or year is named;
    // last year's exams sat in it otherwise. Applied before counting, so the
    // totals and pages match what is shown.
    if (!query.subjectOfferingId && (user?.role === 'TEACHER' || academicYearId)) {
      const inYear = await scopedOfferingIds(this.examModel.db, academicYearId);
      if (inYear) query.subjectOfferingId = { $in: inYear };
    }


    // Makeups are listed under their original, never as rows of their own.
    query.makeupOf = null;

    const total = await this.examModel.countDocuments(query).exec();

    const paginationMate = getPagination(pagination.page, pagination.limit, total);

    const isPaginationRequested = pagination.page !== undefined || pagination.limit !== undefined;

    let examsQuery = this.examModel
      .find(query).sort({ createdAt: -1 })
      .populate(ExamRules.GRADES_CRITERIA_POPULATE)
      .populate(ExamRules.SUBJECT_OFFERING_POPULATE)
      .populate({ path: 'classIds', select: ExamRules.CLASS_FIELDS_GENDER })
      .populate({ path: 'createdBy', select: ExamRules.TEACHER_FIELDS });

    if (isPaginationRequested) {
      examsQuery = examsQuery.skip(paginationMate.skip).limit(paginationMate.limit);
    }

    const exams = await examsQuery.exec();
    const totalDocs = paginationMate.total;
    const totalPages = paginationMate.totalPages;

    // «3 بانتظار التصحيح» on each exam, in one query for the page.
    const pending = await this.pendingReviewCounts(exams.map((e) => e._id));
    const makeups = await this.makeupsByOriginal(exams.map((e) => e._id));
    const present = (exam: any) => {
      const base: any = transformExamResponse(exam);
      if (user?.role === 'STUDENT') {
        base.questions = this.rules.forStudent(base);
        delete base.studentIds;
      }
      base.pendingReviewCount = pending.get(String(exam._id)) ?? 0;
      base.makeups = makeups.get(String(exam._id)) ?? [];
      return base;
    };

    if (isPaginationRequested) {
      return {
        data: exams.map(present),
        totalDocs,
        totalPages
      };
    }

    return exams.map(present);
  }

  /** originalId → its makeups, as a list nests them: dates, how many set and taken. */
  private async makeupsByOriginal(originalIds: any[]): Promise<Map<string, any[]>> {
    const out = new Map<string, any[]>();
    if (!originalIds.length) return out;
    const makeups: any[] = await this.examModel
      .find({ makeupOf: { $in: originalIds.map((id) => new mongoose.Types.ObjectId(String(id))) } })
      .select('_id makeupOf startDate endDate duration studentIds createdAt')
      .sort({ createdAt: 1 })
      .lean()
      .exec();
    if (!makeups.length) return out;
    const ids = makeups.map((x) => x._id);
    const [taken, pending] = await Promise.all([
      this.examResultModel
        .aggregate([
          { $match: { examId: { $in: ids }, submitted: true } },
          { $group: { _id: '$examId', count: { $sum: 1 } } },
        ])
        .exec(),
      this.pendingReviewCounts(ids),
    ]);
    const takenOf = new Map(taken.map((r: any) => [String(r._id), r.count]));
    for (const x of makeups) {
      const key = String(x.makeupOf);
      if (!out.has(key)) out.set(key, []);
      out.get(key)!.push({
        _id: x._id,
        startDate: x.startDate,
        endDate: x.endDate,
        duration: x.duration,
        studentCount: (x.studentIds ?? []).length,
        takenCount: takenOf.get(String(x._id)) ?? 0,
        pendingReviewCount: pending.get(String(x._id)) ?? 0,
      });
    }
    return out;
  }

  /** examId → papers waiting for the teacher to mark an essay. */
  private async pendingReviewCounts(examIds: any[]): Promise<Map<string, number>> {
    if (!examIds.length) return new Map();
    const rows = await this.examResultModel
      .aggregate([
        { $match: { examId: { $in: examIds.map((id) => new mongoose.Types.ObjectId(String(id))) }, status: 'pending_review', submitted: true } },
        { $group: { _id: '$examId', count: { $sum: 1 } } },
      ])
      .exec();
    return new Map(rows.map((r: any) => [String(r._id), r.count]));
  }

  async findOne(id: string, user?: any) {
    validateObjectId(id, 'معرف exam');

    // The exam carries its answer key. A teacher reads her own, and the exams
    // of subjects she teaches (the shared final, a colleague's quiz she may
    // cover) — not every exam in the school by id.
    if (user?.role === 'TEACHER') {
      const meta = await this.examModel.findById(id).select('createdBy subjectOfferingId').exec();
      if (
        meta &&
        String(meta.createdBy) !== String(user.userId) &&
        !(await this.rules.teachesOffering(user.userId, meta.subjectOfferingId))
      ) {
        throw new ForbiddenException('ليس لديك صلاحية لعرض هذا الامتحان');
      }
    }

    const exam = await this.examModel
      .findById(id)
      .populate(ExamRules.GRADES_CRITERIA_POPULATE)
      .populate(ExamRules.SUBJECT_OFFERING_POPULATE)
      .populate({ path: 'classIds', select: ExamRules.CLASS_FIELDS_GENDER })
      .populate({ path: 'createdBy', select: ExamRules.TEACHER_FIELDS })
      .exec();

    if (!exam) {
      throw new NotFoundException(`الامتحان ذو المعرف ${id} غير موجود`);
    }

    const base: any = transformExamResponse(exam);
    // The exam carries its answer key and model answers; a student reading
    // it by id gets the questions only.
    if (user?.role === 'STUDENT') base.questions = this.rules.forStudent(base);
    return base;
  }
}
