import { NotFoundException, BadRequestException } from '@nestjs/common';
import * as mongoose from 'mongoose';
import { UpdateExamDto } from './dto/update-exam.dto';
import { transformExamResponse } from './transforms/response.transform';
import { CreateMakeupExamDto } from './dto/makeup-exam.dto';
import { validateObjectId } from '../common/utils/object-id.util';
import { ExamRules, ExamsDeps } from './exam-rules';

/** Makeup exams («اختبار بديل»): who may sit one, and setting, changing and announcing it. */
export class ExamMakeupService {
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

  private get subjectOfferingModel() {
    return this.deps().subjectOfferingModel;
  }

  private get notifications() {
    return this.deps().notifications;
  }

  private get attendanceModel() {
    return this.deps().attendanceModel;
  }

  private get logger() {
    return this.deps().logger;
  }

  // ─────────────────────────────────────────── الاختبار البديل
  /** The original exam a makeup is made of — never a makeup itself. */
  private async loadOriginal(examId: string): Promise<any> {
    validateObjectId(examId, 'معرف exam');
    const exam: any = await this.examModel.findById(examId).exec();
    if (!exam) throw new NotFoundException(`الامتحان ذو المعرف ${examId} غير موجود`);
    if (exam.makeupOf) {
      throw new BadRequestException('لا يكون للاختبار البديل اختبار بديل؛ أنشئه من الاختبار الأصلي');
    }
    return exam;
  }

  /**
   * The original's classes this caller may give a makeup in: a teacher, the
   * ones she teaches this subject to (as in the essay review); an admin, all.
   */
  private async makeupClassIds(original: any, user: any): Promise<string[]> {
    const all = (original.classIds ?? []).map(String);
    if (user?.role !== 'TEACHER') return all;
    const mine = new Set(
      (
        await this.lectureModel
          .distinct('classId', {
            teacherId: new mongoose.Types.ObjectId(String(user.userId)),
            subjectOfferingId: original.subjectOfferingId,
          })
          .exec()
      ).map(String),
    );
    return all.filter((id: string) => mine.has(id));
  }

  /** Mark the original's papers whose time ran out, so they count as sat. */
  private async closeExpired(exam: any): Promise<void> {
    const open = await this.examResultModel.find({ examId: exam._id, submitted: { $ne: true } }).exec();
    for (const session of open) {
      if (ExamRules.expired(session, exam)) await this.rules.finalizeSession(session, exam);
    }
  }

  /**
   * Who sat what, for an original and its makeups: submitted papers on the
   * original, submitted papers on each makeup, and the makeups themselves.
   */
  private async makeupState(original: any) {
    const makeups: any[] = await this.examModel
      .find({ makeupOf: original._id })
      .select('_id startDate endDate studentIds createdAt')
      .sort({ createdAt: 1 })
      .lean()
      .exec();
    const [onOriginal, onMakeups] = await Promise.all([
      this.examResultModel.distinct('studentId', { examId: original._id, submitted: true }).exec(),
      makeups.length
        ? this.examResultModel
            .find({ examId: { $in: makeups.map((x) => x._id) }, submitted: true })
            .select('examId studentId')
            .lean()
            .exec()
        : Promise.resolve([] as any[]),
    ]);
    return {
      makeups,
      satOriginal: new Set(onOriginal.map(String)),
      satMakeup: new Set((onMakeups as any[]).map((r) => `${r.examId}|${r.studentId}`)),
    };
  }

  /**
   * Every student must be a current candidate: in the caller's classes of the
   * exam, no paper handed in on it or on any of its makeups, and not already
   * in a makeup of it that is still open. `exceptMakeup` is the makeup being
   * edited. Returns the students, for their names.
   */
  private async assertMakeupCandidates(original: any, studentIds: string[], user: any, exceptMakeup?: any) {
    if (!studentIds.length) return [];
    const classIds = new Set(await this.makeupClassIds(original, user));
    const students: any[] = await this.studentModel
      .find({ _id: { $in: studentIds.map((id) => new mongoose.Types.ObjectId(id)) } })
      .select('name classId')
      .lean()
      .exec();
    const byId = new Map(students.map((x) => [String(x._id), x]));
    const { makeups, satOriginal, satMakeup } = await this.makeupState(original);
    const now = Date.now();

    for (const id of studentIds) {
      const student = byId.get(id);
      if (!student) throw new BadRequestException('طالبة غير موجودة');
      const name = student.name ?? 'الطالبة';
      if (!classIds.has(String(student.classId))) {
        throw new BadRequestException(`${name} ليست من طالبات هذا الاختبار في فصولك`);
      }
      if (satOriginal.has(id)) {
        throw new BadRequestException(`${name} أدّت الاختبار الأصلي`);
      }
      for (const makeup of makeups) {
        if (exceptMakeup && String(makeup._id) === String(exceptMakeup._id)) continue;
        if (satMakeup.has(`${makeup._id}|${id}`)) {
          throw new BadRequestException(`${name} أدّت اختبارًا بديلًا لهذا الاختبار`);
        }
        const isIn = (makeup.studentIds ?? []).some((s: any) => String(s) === id);
        if (isIn && new Date(makeup.endDate).getTime() >= now) {
          throw new BadRequestException(`${name} لديها اختبار بديل قائم`);
        }
      }
    }
    return students;
  }

  /**
   * «اختبار بديل»: the students of the exam's classes (the caller's) who have
   * not handed it in, each with her absence on the exam's days — information
   * for the teacher, not a rule — and the makeup she is already in.
   */
  async makeupCandidates(examId: string, user: any) {
    const original = await this.loadOriginal(examId);
    await this.rules.assertTeacherMayManage(original, user);
    await this.closeExpired(original);

    const classIds = await this.makeupClassIds(original, user);
    const students: any[] = classIds.length
      ? await this.studentModel
          .find({ classId: { $in: classIds.map((id) => new mongoose.Types.ObjectId(id)) }, isActive: { $ne: false } })
          .select('name classId')
          .lean()
          .exec()
      : [];
    const { makeups, satOriginal, satMakeup } = await this.makeupState(original);
    const missed = students.filter((x) => !satOriginal.has(String(x._id)));

    // Absence on any day of the exam's window.
    const from = new Date(original.startDate);
    from.setUTCHours(0, 0, 0, 0);
    const absences: any[] =
      this.attendanceModel && missed.length
        ? await this.attendanceModel
            .find({
              studentId: { $in: missed.map((x) => x._id) },
              date: { $gte: from, $lte: new Date(original.endDate) },
            })
            .select('studentId date excuseStatus')
            .lean()
            .exec()
        : [];

    const names = new Map(
      (
        await this.classModel
          .find({ _id: { $in: classIds.map((id) => new mongoose.Types.ObjectId(id)) } })
          .select('name')
          .lean()
          .exec()
      ).map((c: any) => [String(c._id), c.name]),
    );
    const now = Date.now();
    const order = { excused: 0, unexcused: 1, none: 2 } as const;

    const candidates = missed
      .map((x) => {
        const sid = String(x._id);
        const mine = absences.filter((a) => String(a.studentId) === sid);
        const absence: keyof typeof order = mine.some((a) => a.excuseStatus === 'accepted')
          ? 'excused'
          : mine.length
            ? 'unexcused'
            : 'none';
        // The most recent makeup she is in.
        const makeup = [...makeups].reverse().find((m) => (m.studentIds ?? []).some((s: any) => String(s) === sid));
        return {
          studentId: sid,
          name: x.name ?? null,
          className: names.get(String(x.classId)) ?? null,
          absence,
          absenceDates: [...new Set(mine.map((a) => new Date(a.date).toISOString().slice(0, 10)))].sort(),
          makeup: makeup
            ? {
                examId: String(makeup._id),
                startDate: makeup.startDate,
                endDate: makeup.endDate,
                status: satMakeup.has(`${makeup._id}|${sid}`)
                  ? 'taken'
                  : new Date(makeup.endDate).getTime() < now
                    ? 'missed'
                    : 'scheduled',
              }
            : null,
        };
      })
      .sort(
        (a, b) =>
          order[a.absence] - order[b.absence] || String(a.name ?? '').localeCompare(String(b.name ?? ''), 'ar'),
      );

    return {
      message: 'تم استرجاع المرشحات للاختبار البديل',
      data: { examId: String(original._id), candidates },
    };
  }

  /** YYYY-MM-DD is the whole day, as when an exam is created; a date-time is that moment. */
  private static makeupDate(value: any, edge: 'start' | 'end'): Date {
    if (value instanceof Date) return value;
    const text = String(value ?? '');
    const d = new Date(text);
    if (Number.isNaN(d.getTime())) throw new BadRequestException('تاريخ غير صالح');
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      if (edge === 'start') d.setHours(0, 0, 0, 0);
      else d.setHours(23, 59, 59, 999);
    }
    return d;
  }

  async createMakeup(examId: string, dto: CreateMakeupExamDto, user: any) {
    const original = await this.loadOriginal(examId);
    await this.rules.assertTeacherMayManage(original, user);

    const studentIds = [...new Set((dto.studentIds ?? []).map(String))];
    if (studentIds.length < 1 || studentIds.length > 200) {
      throw new BadRequestException('اختر من طالبة واحدة إلى 200 طالبة');
    }
    const startDate = ExamMakeupService.makeupDate(dto.startDate, 'start');
    const endDate = ExamMakeupService.makeupDate(dto.endDate, 'end');
    if (startDate > endDate) {
      throw new BadRequestException('بداية الاختبار البديل يجب أن تسبق نهايته');
    }
    if (endDate.getTime() <= Date.now()) {
      throw new BadRequestException('موعد الاختبار البديل يجب أن يكون اليوم أو بعده');
    }

    await this.closeExpired(original);
    await this.assertMakeupCandidates(original, studentIds, user);

    // A copy of the original's questions (new ids — the teacher usually
    // changes the one that leaked), or her own, under the same rules.
    let questions: any[];
    if (dto.copyQuestions) {
      questions = (original.questions ?? []).map((q: any) => ({
        type: q.type ?? 'mcq',
        question: q.question,
        options: [...(q.options ?? [])],
        correctAnswer: q.correctAnswer ?? null,
        modelAnswer: q.modelAnswer ?? null,
        marks: q.marks ?? null,
      }));
    } else {
      if (!dto.questions?.length) {
        throw new BadRequestException('أضف أسئلة الاختبار البديل، أو انسخ أسئلة الاختبار الأصلي');
      }
      questions = this.rules.normalizeQuestions(dto.questions);
    }

    // No assertWithinCount: a makeup stands in for an exam, it is not another.
    const makeup = await this.examModel.create({
      gradesCriteriaId: original.gradesCriteriaId ?? null,
      subjectOfferingId: original.subjectOfferingId,
      classIds: original.classIds,
      examType: original.examType,
      grade: original.grade,
      // createdBy is a Teacher; an admin's makeup stays the teacher's exam.
      createdBy: user?.role === 'TEACHER' ? user.userId : original.createdBy,
      startDate,
      endDate,
      duration: dto.duration,
      questions,
      makeupOf: original._id,
      studentIds: studentIds.map((id) => new mongoose.Types.ObjectId(id)),
    });

    await this.notifyMakeup(makeup, studentIds);

    await makeup.populate([
      ExamRules.GRADES_CRITERIA_POPULATE,
      { path: 'classIds', select: ExamRules.CLASS_FIELDS_GENDER },
    ]);
    return {
      message: 'تم إنشاء الاختبار البديل',
      data: transformExamResponse(makeup),
    };
  }

  /**
   * PATCH on a makeup: its dates, duration, questions and students. What it
   * copied from the original stays the original's. A student added is checked
   * and told; one who has started it cannot be removed.
   */
  async updateMakeup(makeup: any, dto: UpdateExamDto, user: any) {
    // What the makeup copied from the original cannot change. The edit form
    // sends every field on every save, so an unchanged value is ignored —
    // refusing it refused every save, a question fixed included.
    const ids = (v: any) => (Array.isArray(v) ? v : [v]).map((x: any) => String(x?._id ?? x)).sort().join(',');
    const changed = (k: 'subjectOfferingId' | 'classIds' | 'examType' | 'grade') => {
      const sent = (dto as any)[k];
      if (sent === undefined || sent === null) return false;
      if (k === 'grade') return Math.abs(Number(sent) - Number(makeup.grade)) > 1e-9;
      if (k === 'examType') return String(sent) !== String(makeup.examType);
      return ids(sent) !== ids(makeup[k]);
    };
    if ((['subjectOfferingId', 'classIds', 'examType', 'grade'] as const).some(changed)) {
      throw new BadRequestException('المادة والفصول والنوع والدرجة تُنسخ من الاختبار الأصلي ولا تُعدَّل في الاختبار البديل');
    }
    const startDate = dto.startDate ? new Date(dto.startDate) : makeup.startDate;
    const endDate = dto.endDate ? new Date(dto.endDate) : makeup.endDate;
    if (new Date(startDate) > new Date(endDate)) {
      throw new BadRequestException('بداية الاختبار البديل يجب أن تسبق نهايته');
    }

    const update: any = {};
    if (dto.startDate) update.startDate = startDate;
    if (dto.endDate) update.endDate = endDate;
    if (dto.duration !== undefined) update.duration = dto.duration;
    if (dto.questions) update.questions = dto.questions;

    let added: string[] = [];
    if (dto.studentIds !== undefined) {
      const next = [...new Set(dto.studentIds.map(String))];
      const current = (makeup.studentIds ?? []).map(String);
      const removed = current.filter((id: string) => !next.includes(id));
      added = next.filter((id) => !current.includes(id));

      if (removed.length) {
        const started: any[] = await this.examResultModel
          .find({ examId: makeup._id, studentId: { $in: removed.map((id: string) => new mongoose.Types.ObjectId(id)) } })
          .populate({ path: 'studentId', select: 'name' })
          .lean()
          .exec();
        if (started.length) {
          throw new BadRequestException(`${started[0].studentId?.name ?? 'الطالبة'} بدأت الاختبار البديل ولا يمكن إزالتها`);
        }
      }
      if (added.length) {
        const original = await this.loadOriginal(String(makeup.makeupOf));
        await this.closeExpired(original);
        await this.assertMakeupCandidates(original, added, user, makeup);
      }
      update.studentIds = next.map((id) => new mongoose.Types.ObjectId(id));
    }

    const updated = await this.examModel.findByIdAndUpdate(makeup._id, update, { new: true, runValidators: true });
    if (added.length) await this.notifyMakeup(updated, added);
    await updated.populate([
      ExamRules.GRADES_CRITERIA_POPULATE,
      { path: 'classIds', select: ExamRules.CLASS_FIELDS_GENDER },
    ]);
    return transformExamResponse(updated);
  }

  /** "2026-12-08 08:00" in the school's own time. */
  private async whenLabel(date: Date, schoolId: any): Promise<string> {
    let tz = 'Asia/Riyadh';
    try {
      const School = this.examModel.db?.models?.['School'];
      const school: any = School && schoolId
        ? await School.findById(schoolId).select('settings.timezone').setOptions({ skipTenantScope: true }).lean().exec()
        : null;
      tz = school?.settings?.timezone || tz;
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).formatToParts(new Date(date));
      const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
      return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
    } catch {
      return new Date(date).toISOString().slice(0, 16).replace('T', ' ');
    }
  }

  /** makeup_exam_scheduled to each student (and her family, through the student's own delivery). Never throws. */
  private async notifyMakeup(makeup: any, studentIds: string[]): Promise<void> {
    if (!this.notifications || !studentIds.length) return;
    try {
      const offering: any = await this.subjectOfferingModel
        .findById(makeup.subjectOfferingId)
        .populate('subjectId', 'subjectName')
        .lean()
        .exec();
      const subjectName = offering?.subjectId?.subjectName ?? '';
      const start = await this.whenLabel(makeup.startDate, makeup.schoolId);
      const end = await this.whenLabel(makeup.endDate, makeup.schoolId);
      for (const studentId of studentIds) {
        await this.notifications.notify({
          recipientId: studentId,
          type: 'makeup_exam_scheduled',
          title: 'اختبار بديل',
          body: `حُدِّد لكِ اختبار بديل في ${subjectName} من ${start} إلى ${end}، ومدته ${makeup.duration} دقيقة.`,
          data: {
            examId: String(makeup._id),
            makeupOf: String(makeup.makeupOf),
            subjectName,
            startDate: new Date(makeup.startDate).toISOString(),
            endDate: new Date(makeup.endDate).toISOString(),
          },
        });
      }
    } catch (error: any) {
      this.logger.error(`Could not announce makeup ${makeup?._id}: ${error?.message}`);
    }
  }
}
