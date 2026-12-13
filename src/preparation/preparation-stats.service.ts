import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Preparation, REVIEW_STATUSES } from './schemas/preparation.schema';
import { PreparationResource } from './schemas/preparation-resource.schema';
import { Exam } from '../exams/schemas/exam.schema';
import { ExamType } from '../exams/enums/exam-type.enum';
import { Teacher } from '../teachers/schemas/teacher.schema';
import { StatsPeriodQueryDto } from '../common/dto/stats-period-query.dto';
import { instantBounds, resolveStatsPeriod } from '../common/utils/stats-period.util';
import { dayKey } from '../common/utils/calendar-day.util';
import { schoolDayKey } from '../common/utils/school-date.util';

const id = (v: any) => String(v?._id ?? v ?? '');

/** Resource types as the report names them. */
const RESOURCE_KEYS = { activity: 'activities', enrichment: 'enrichments', quiz: 'quizzes', homework: 'homework' } as const;
type ResourceKey = (typeof RESOURCE_KEYS)[keyof typeof RESOURCE_KEYS];
type ByStatus = Record<(typeof REVIEW_STATUSES)[number], number>;
const EXAM_TYPES = Object.values(ExamType);

export interface PreparationStatsQuery extends StatsPeriodQueryDto {
  teacherId?: string;
  subjectOfferingId?: string;
}

const byStatus = (): ByStatus => Object.fromEntries(REVIEW_STATUSES.map((s) => [s, 0])) as ByStatus;
const emptyCounts = () => ({
  lessons: byStatus(),
  activities: byStatus(),
  enrichments: byStatus(),
  quizzes: byStatus(),
  homework: byStatus(),
  exams: Object.fromEntries(EXAM_TYPES.map((t) => [t, 0])) as Record<ExamType, number>,
});
type Counts = ReturnType<typeof emptyCounts>;

/**
 * «إحصائية تحضير المعلمات»: per teacher, the lessons prepared and the
 * activities, enrichments, quizzes and homework they carry, split by review
 * status so the page can show «approved only» or «everything» without asking
 * again; and the tests she made on the exams page.
 *
 * Four reads (preparations, their resources, exams, teachers), grouped here.
 */
@Injectable()
export class PreparationStatsService {
  constructor(
    @InjectModel(Preparation.name) private readonly preparations: Model<Preparation>,
    @InjectModel(PreparationResource.name) private readonly resources: Model<PreparationResource>,
    @InjectModel(Exam.name) private readonly exams: Model<Exam>,
    @InjectModel(Teacher.name) private readonly teachers: Model<Teacher>,
  ) {}

  async stats(query: PreparationStatsQuery) {
    const period = await resolveStatsPeriod(this.preparations.db, query);
    const teacherOid = query.teacherId ? new Types.ObjectId(query.teacherId) : null;
    const offeringOid = query.subjectOfferingId ? new Types.ObjectId(query.subjectOfferingId) : null;

    // A preparation belongs to the period by its week: `weekOf` is the
    // Saturday that opens it, and from <= weekOf <= to. So a week that starts
    // on 28 November counts in November even though most of it is December,
    // and every preparation is in exactly one month.
    const prepFilter: any = { weekOf: { $gte: period.from, $lte: period.to }, submittedBy: { $ne: null } };
    if (teacherOid) prepFilter.submittedBy = teacherOid;
    // `subject` is Mixed: old rows hold the id as a string.
    if (offeringOid) prepFilter.subject = { $in: [offeringOid, String(offeringOid)] };

    // Tests made on the exams page. A quiz generated from a preparation is
    // already counted under its preparation's quizzes, and a make-up is the
    // same test again.
    const examFilter: any = { startDate: instantBounds(period), generatedFromPreparation: null, makeupOf: null };
    if (teacherOid) examFilter.createdBy = teacherOid;
    if (offeringOid) examFilter.subjectOfferingId = offeringOid;

    const [preps, exams, teachers] = await Promise.all([
      this.preparations.find(prepFilter).select('submittedBy reviewStatus').lean() as Promise<any[]>,
      this.exams.find(examFilter).select('createdBy examType startDate').lean() as Promise<any[]>,
      this.teachers.find(teacherOid ? { _id: teacherOid } : {}).select('name specialization isActive serviceEndedAt').lean() as Promise<any[]>,
    ]);
    const resources: any[] = preps.length
      ? await this.resources
          .find({ preparationId: { $in: preps.map((p) => p._id) } })
          .select('preparationId type')
          .lean()
      : [];

    const counts = new Map<string, Counts>();
    const of = (tid: string) => {
      if (!counts.has(tid)) counts.set(tid, emptyCounts());
      return counts.get(tid)!;
    };
    const statusOf = new Map<string, { tid: string; status: keyof ByStatus }>();
    for (const p of preps) {
      const status = (REVIEW_STATUSES as readonly string[]).includes(p.reviewStatus) ? (p.reviewStatus as keyof ByStatus) : 'draft';
      const tid = id(p.submittedBy);
      statusOf.set(id(p), { tid, status });
      of(tid).lessons[status]++;
    }
    for (const r of resources) {
      const key: ResourceKey | undefined = (RESOURCE_KEYS as any)[r.type];
      const prep = statusOf.get(id(r.preparationId));
      if (!key || !prep) continue;
      of(prep.tid)[key][prep.status]++;
    }
    const fromKey = dayKey(period.from);
    const toKey = dayKey(period.to);
    for (const e of exams) {
      const day = schoolDayKey(e.startDate);
      if (day < fromKey || day > toKey || !EXAM_TYPES.includes(e.examType) || !e.createdBy) continue;
      of(id(e.createdBy)).exams[e.examType as ExamType]++;
    }

    // Every teacher still at the school, with zeros where she has nothing;
    // and a teacher who has left, only when she has something in the period.
    const rows = teachers
      .map((t) => {
        const left = t.isActive === false || Boolean(t.serviceEndedAt);
        return { t, left, c: counts.get(id(t)) };
      })
      .filter(({ left, c }) => !left || c)
      .map(({ t, left, c }) => ({
        teacherId: id(t),
        name: t.name || '',
        specialization: t.specialization || '',
        left,
        ...(c ?? emptyCounts()),
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ar'));

    const totals = emptyCounts();
    for (const row of rows) {
      for (const key of ['lessons', 'activities', 'enrichments', 'quizzes', 'homework'] as const) {
        for (const s of REVIEW_STATUSES) totals[key][s] += row[key][s];
      }
      for (const t of EXAM_TYPES) totals.exams[t] += row.exams[t];
    }

    return { data: { from: fromKey, to: toKey, rows, totals } };
  }
}
