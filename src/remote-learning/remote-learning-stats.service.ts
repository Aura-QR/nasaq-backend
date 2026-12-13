import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { RemoteDay } from './schemas/remote-day.schema';
import { RemoteLessonLink } from './schemas/remote-lesson-link.schema';
import { RemoteLearningService } from './remote-learning.service';
import { Lecture } from '../lectures/schemas/lecture.schema';
import { Class } from '../classes/schemas/class.schema';
import { Teacher } from '../teachers/schemas/teacher.schema';
import { Student } from '../students/schemas/student.schema';
import { TeacherAttendance } from '../teacher-attendance/schemas/teacher-attendance.schema';
import { TeacherAbsenceExcuse } from '../teacher-attendance/schemas/teacher-absence-excuse.schema';
import { LeaveRequest } from '../duty/schemas/leave-request.schema';
import { Attendance } from '../attendance/schemas/attendance.schema';
import { DailyTracking } from '../daily-tracking/schemas/daily-tracking.schema';
import { Preparation } from '../preparation/schemas/preparation.schema';
import { PreparationResource } from '../preparation/schemas/preparation-resource.schema';
import { HomeworkSubmission } from '../preparation/schemas/homework-submission.schema';
import { Exam } from '../exams/schemas/exam.schema';
import { ExamResult } from '../exams/schemas/exam-result.schema';
import { workingDatesBetween } from '../attendance/attendance.utils';
import { rateOf } from '../teacher-attendance/attendance-rates.util';
import { isActivityLecture } from '../subjects/activity.util';
import { countableDay } from '../teacher-attendance/teacher-presence.util';
import {
  StatsPeriod,
  dayBounds,
  instantBounds,
  resolveStatsPeriod,
} from '../common/utils/stats-period.util';
import { dayKey } from '../common/utils/calendar-day.util';
import { schoolDayKey } from '../common/utils/school-date.util';
import { RemoteStatsQueryDto } from './dto';

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const id = (v: any) => String(v?._id ?? v ?? '');

/** One day of the report: which classes it covers, and which of those are remote. */
interface ScopeDay {
  date: string;
  remote: boolean;
  classIds: Set<string>;
  remoteClassIds: Set<string>;
}

/** Counts for one day, or for the whole period. */
class Tally {
  lessons = 0;
  remoteLessons = 0;
  lessonsWithLink = 0;
  teachers = new Set<string>();
  teacherDays = new Set<string>();
  checkedIn = 0;
  absentExcused = 0;
  absentUnexcused = 0;
  remoteCheckIns = 0;
  studentDays = 0;
  absences = 0;
  participationRows = 0;
  participated = 0;
  homeworkAssigned = 0;
  submissions = 0;
  submitters = new Set<string>();
  exams = new Set<string>();
  attempts = 0;
  takers = new Set<string>();

  /** `withLinks` false: no lesson in it was remote, so a link was never expected. */
  out(withLinks: boolean) {
    return {
      lessons: this.lessons,
      remoteLessons: this.remoteLessons,
      lessonsWithLink: withLinks ? this.lessonsWithLink : null,
      teachersExpected: this.teachers.size,
      teacherDaysExpected: this.teacherDays.size,
      teacherDaysCheckedIn: this.checkedIn,
      teacherDaysAbsentExcused: this.absentExcused,
      teacherDaysAbsentUnexcused: this.absentUnexcused,
      remoteCheckIns: this.remoteCheckIns,
      studentDays: this.studentDays,
      studentAbsences: this.absences,
      studentAttendanceRate: rateOf(this.studentDays - this.absences, this.studentDays),
      participationRows: this.participationRows,
      participationRate: rateOf(this.participated, this.participationRows),
      homeworkAssigned: this.homeworkAssigned,
      homeworkSubmissions: this.submissions,
      homeworkSubmitters: this.submitters.size,
      examsOpen: this.exams.size,
      examAttempts: this.attempts,
      examTakers: this.takers.size,
    };
  }
}

interface ClassTally {
  classId: string;
  className: string;
  days: number;
  lessons: number;
  students: number;
  studentDays: number;
  studentAbsences: number;
  homeworkSubmissions: number;
  examAttempts: number;
}

interface TeacherTally {
  lessons: number;
  lessonsWithLink: number;
  days: Set<string>;
  daysCheckedIn: number;
  daysAbsentExcused: number;
  daysAbsentUnexcused: number;
  remoteCheckIns: number;
  homeworkAssigned: number;
  exams: Set<string>;
}

/**
 * «إحصائيات المنصة: الحصص والحضور والتفاعل» for the school's distance-learning
 * documentation file.
 *
 * Read-only, and built from records the school already keeps. Each collection
 * is read once for the whole period and grouped here; nothing is queried per
 * day or per class.
 *
 * A (class, day) pair is "in scope" when the class is covered that day:
 * `remote` — the remote days' stages; `all` — every working day, every class.
 * Every per-day figure (lessons, absences, homework by due day, submissions
 * and exam attempts by the day they happened) counts only pairs in scope, so
 * `totals` is the sum of `byDay` except for the distinct counts.
 */
@Injectable()
export class RemoteLearningStatsService {
  constructor(
    private readonly remote: RemoteLearningService,
    @InjectModel(RemoteDay.name) private readonly days: Model<RemoteDay>,
    @InjectModel(RemoteLessonLink.name) private readonly links: Model<RemoteLessonLink>,
    @InjectModel(Lecture.name) private readonly lectures: Model<Lecture>,
    @InjectModel(Class.name) private readonly classes: Model<Class>,
    @InjectModel(Teacher.name) private readonly teachers: Model<Teacher>,
    @InjectModel(Student.name) private readonly students: Model<Student>,
    @InjectModel(TeacherAttendance.name) private readonly teacherAttendance: Model<TeacherAttendance>,
    @InjectModel(Attendance.name) private readonly attendance: Model<Attendance>,
    @InjectModel(DailyTracking.name) private readonly tracking: Model<DailyTracking>,
    @InjectModel(Preparation.name) private readonly preparations: Model<Preparation>,
    @InjectModel(PreparationResource.name) private readonly resources: Model<PreparationResource>,
    @InjectModel(HomeworkSubmission.name) private readonly submissions: Model<HomeworkSubmission>,
    @InjectModel(Exam.name) private readonly exams: Model<Exam>,
    @InjectModel(ExamResult.name) private readonly examResults: Model<ExamResult>,
    @InjectModel(TeacherAbsenceExcuse.name) private readonly excuses: Model<TeacherAbsenceExcuse>,
    @InjectModel(LeaveRequest.name) private readonly leaves: Model<LeaveRequest>,
  ) {}

  private async settingsOf(schoolId: any): Promise<any> {
    const School = this.lectures.db.models['School'];
    if (!School || !schoolId || !Types.ObjectId.isValid(String(schoolId))) return {};
    const school: any = await School.findById(schoolId).select('settings').setOptions({ skipTenantScope: true }).lean().exec();
    return school?.settings ?? {};
  }

  /** The year's classes (every class when the school has no year), with their stage. */
  private async classesInScope(period: StatsPeriod, stageId?: string) {
    const rows: any[] = await this.classes.find(period.yearId ? { academicYearId: period.yearId } : {}).select('name').lean();
    const stageOf = await this.remote.stageOfClasses(rows.map(id));
    return rows
      .map((c) => ({ id: id(c), name: c.name || '', stageId: stageOf.get(id(c)) || '' }))
      .filter((c) => !stageId || c.stageId === stageId);
  }

  /** The days of the report and, for each, the classes it covers. */
  private scopeDays(
    period: StatsPeriod,
    settings: any,
    scope: 'remote' | 'all',
    classes: { id: string; stageId: string }[],
    remoteRows: any[],
  ): ScopeDay[] {
    const all = new Set(classes.map((c) => c.id));
    const out: ScopeDay[] = [];
    // Working days only, for `remote` too: a remote period declared Sunday to
    // the next Thursday spans a weekend nobody teaches, and a holiday inside
    // one is still a holiday.
    for (const date of workingDatesBetween(settings, period.from, period.to).map(dayKey)) {
      const rows = remoteRows.filter((r) => dayKey(r.startDate) <= date && date <= dayKey(r.endDate));
      const remoteClassIds = new Set(
        rows.length ? classes.filter((c) => this.remote.covers(rows, c.stageId)).map((c) => c.id) : [],
      );
      if (scope === 'remote') {
        if (remoteClassIds.size) out.push({ date, remote: true, classIds: remoteClassIds, remoteClassIds });
      } else {
        out.push({ date, remote: remoteClassIds.size > 0, classIds: all, remoteClassIds });
      }
    }
    return out;
  }

  /** `opts.now`: the moment the report is read at, for tests. */
  async stats(query: RemoteStatsQueryDto, user: any, opts: { now?: Date } = {}) {
    const scope = query.scope === 'all' ? 'all' : 'remote';
    const period = await resolveStatsPeriod(this.lectures.db, query);
    const [settings, classes, remoteRows] = await Promise.all([
      this.settingsOf(user?.schoolId),
      this.classesInScope(period, query.stageId),
      this.days.find({ startDate: { $lte: period.to }, endDate: { $gte: period.from } }).lean() as Promise<any[]>,
    ]);
    // Only the days that have ended, by the rule «حضور المعلمين» uses: today
    // once the school day is over, never a day after it. Otherwise at 09:00
    // every teacher not yet checked in, and every day left in the term, would
    // count as an unexcused absence, and lessons never taught as lessons.
    // Every figure below is built from `days`, so they all follow.
    const isCountable = countableDay(settings, opts.now);
    const days = this.scopeDays(period, settings, scope, classes, remoteRows).filter((d) => isCountable(d.date));
    const dayOf = new Map(days.map((d) => [d.date, d]));
    const inScope = (classId: string, date: string) => Boolean(dayOf.get(date)?.classIds.has(classId));
    const classOids = classes.map((c) => new Types.ObjectId(c.id));
    const anyDay = days.length > 0 && classOids.length > 0;

    // ── load: each collection once for the whole period
    const lectures: any[] = anyDay
      ? await this.lectures
          .find({ ...period.lectureTermFilter, classId: { $in: classOids } })
          .select('classId teacherId dayOfWeek subjectOfferingId termId')
          .populate({ path: 'subjectOfferingId', select: 'subjectId', populate: { path: 'subjectId', select: 'isActivity' } })
          .lean()
      : [];
    // An activity period (a kindergarten breakfast) is not a lesson; dayPlan
    // leaves it out of the missing links the same way.
    const lessons = lectures.filter((l) => !isActivityLecture(l));
    const lectureTeacherIds = [...new Set(lessons.map((l) => id(l.teacherId)).filter(Boolean))];
    const anyRemote = days.some((d) => d.remote);

    const teacherOids = lectureTeacherIds.map((t) => new Types.ObjectId(t));
    const [links, checkIns, students, tracking, homework, submissions, exams, excuses, plannedAbsences] = await Promise.all([
      anyRemote && lessons.length
        ? (this.links.find({ lectureId: { $in: lessons.map((l) => l._id) }, date: dayBounds(period) }).select('lectureId date').lean() as Promise<any[]>)
        : [],
      lectureTeacherIds.length
        ? (this.teacherAttendance
            .find({ teacherId: { $in: teacherOids }, date: dayBounds(period) })
            .select('teacherId date method')
            .lean() as Promise<any[]>)
        : [],
      anyDay ? (this.students.find({ classId: { $in: classOids }, isActive: true }).select('classId').lean() as Promise<any[]>) : [],
      anyDay
        ? (this.tracking.find({ classId: { $in: classOids }, date: dayBounds(period) }).select('classId date participation').lean() as Promise<any[]>)
        : [],
      anyDay ? this.homeworkDue(period, classOids) : [],
      anyDay
        ? (this.submissions
            .find({ classId: { $in: classOids }, createdAt: instantBounds(period) })
            .select('studentId classId createdAt')
            .lean() as Promise<any[]>)
        : [],
      anyDay
        ? (this.exams
            .find({
              classIds: { $in: classOids },
              startDate: { $lt: instantBounds(period).$lt },
              endDate: { $gte: instantBounds(period).$gte },
              makeupOf: null,
            })
            .select('classIds startDate endDate createdBy')
            .lean() as Promise<any[]>)
        : [],
      // The reasons for an absence, by the same rule as «حضور المعلمين»
      // (TeacherAbsenceExcuseService.excusedDatesByTeacher): an accepted excuse
      // or an approved planned absence.
      lectureTeacherIds.length
        ? (this.excuses
            .find({ teacherId: { $in: teacherOids }, date: dayBounds(period), status: 'accepted' })
            .select('teacherId date')
            .lean() as Promise<any[]>)
        : [],
      lectureTeacherIds.length
        ? (this.leaves
            .find({ teacherId: { $in: teacherOids }, date: dayBounds(period), kind: 'full_day', status: 'approved' })
            .select('teacherId date')
            .lean() as Promise<any[]>)
        : [],
    ]);

    // Fetch absences for the students in the current roster, regardless of
    // the class stored on the absence. A transfer can leave an older absence
    // pointing at the student's former class.
    const absences: any[] = students.length
      ? await this.attendance
          .find({ studentId: { $in: students.map((s) => s._id) }, date: dayBounds(period) })
          .select('studentId date')
          .lean()
      : [];

    // Reporting convention: students are counted in their current class for
    // the whole period. This is not a reconstruction of historical enrollment.
    const classOfStudent = new Map(students.map((s) => [id(s), id(s.classId)]));
    // exam_results carries no school, so it is kept to this school's students.
    const results: any[] = students.length
      ? await this.examResults
          .find({ studentId: { $in: students.map((s) => s._id) }, submitted: true, startedAt: instantBounds(period) })
          .select('studentId startedAt')
          .lean()
      : [];

    const teacherIds = new Set<string>([
      ...lectureTeacherIds,
      ...homework.map((h) => h.teacherId).filter(Boolean),
      ...exams.map((e) => id(e.createdBy)).filter(Boolean),
    ]);
    const teacherRows: any[] = teacherIds.size
      ? await this.teachers.find({ _id: { $in: [...teacherIds].map((t) => new Types.ObjectId(t)) } }).select('name meetingUrl').lean()
      : [];
    // NOTE: the teacher's standing link as it is today, not as it was on the
    // day: the link is not versioned. A teacher who added hers late makes
    // earlier days look linked.
    const meetingUrl = new Map(teacherRows.map((t) => [id(t), t.meetingUrl || '']));
    const teacherName = new Map(teacherRows.map((t) => [id(t), t.name || '']));

    // ── group
    const total = new Tally();
    const byDay = new Map(days.map((d) => [d.date, new Tally()]));
    const byClass = new Map<string, ClassTally>(
      classes.map((c) => [
        c.id,
        { classId: c.id, className: c.name, days: 0, lessons: 0, students: 0, studentDays: 0, studentAbsences: 0, homeworkSubmissions: 0, examAttempts: 0 },
      ]),
    );
    const byTeacher = new Map<string, TeacherTally>();
    const teacher = (tid: string) => {
      if (!byTeacher.has(tid)) {
        byTeacher.set(tid, {
          lessons: 0,
          lessonsWithLink: 0,
          days: new Set(),
          daysCheckedIn: 0,
          daysAbsentExcused: 0,
          daysAbsentUnexcused: 0,
          remoteCheckIns: 0,
          homeworkAssigned: 0,
          exams: new Set(),
        });
      }
      return byTeacher.get(tid)!;
    };
    const both = (date: string, fn: (t: Tally) => void) => {
      fn(byDay.get(date)!);
      fn(total);
    };

    // Lessons and the teachers expected.
    const lessonsOn = new Map<string, any[]>();
    for (const l of lessons) {
      if (!lessonsOn.has(l.dayOfWeek)) lessonsOn.set(l.dayOfWeek, []);
      lessonsOn.get(l.dayOfWeek)!.push(l);
    }
    const linked = new Set(links.map((k) => `${id(k.lectureId)}|${dayKey(k.date)}`));
    // A lecture counts only on the days of its own term, when the period is
    // read term by term (see StatsPeriod.terms).
    const termOf = new Map(period.terms.map((t) => [t.id, t]));
    const inItsTerm = (l: any, date: string) => {
      if (!period.terms.length) return true;
      const t = termOf.get(id(l.termId));
      return Boolean(t && t.from <= date && date <= t.to);
    };
    for (const day of days) {
      for (const l of lessonsOn.get(DAY_NAMES[new Date(`${day.date}T00:00:00Z`).getUTCDay()]) ?? []) {
        const classId = id(l.classId);
        if (!day.classIds.has(classId) || !inItsTerm(l, day.date)) continue;
        const tid = l.teacherId ? id(l.teacherId) : '';
        const remote = day.remoteClassIds.has(classId);
        const hasLink = remote && (linked.has(`${id(l)}|${day.date}`) || Boolean(meetingUrl.get(tid)));
        both(day.date, (t) => {
          t.lessons++;
          if (remote) t.remoteLessons++;
          if (hasLink) t.lessonsWithLink++;
          if (tid) {
            t.teachers.add(tid);
            t.teacherDays.add(`${tid}|${day.date}`);
          }
        });
        byClass.get(classId)!.lessons++;
        if (tid) {
          const tt = teacher(tid);
          tt.lessons++;
          if (hasLink) tt.lessonsWithLink++;
          tt.days.add(day.date);
        }
      }
    }

    // Check-ins on the days a teacher was expected.
    const presentDays = new Set<string>();
    for (const a of checkIns) {
      const tid = id(a.teacherId);
      const date = dayKey(a.date);
      if (!total.teacherDays.has(`${tid}|${date}`)) continue;
      presentDays.add(`${tid}|${date}`);
      const isRemote = a.method === 'remote';
      both(date, (t) => {
        t.checkedIn++;
        if (isRemote) t.remoteCheckIns++;
      });
      const tt = teacher(tid);
      tt.daysCheckedIn++;
      if (isRemote) tt.remoteCheckIns++;
    }

    // Every expected day without a check-in is an absence: excused when she
    // has an accepted excuse or an approved planned absence for it (one Set,
    // so a day with both counts once), unexcused otherwise. A reason on a day
    // she checked in, or had no lesson, changes nothing.
    const excusedDays = new Set([...excuses, ...plannedAbsences].map((e) => `${id(e.teacherId)}|${dayKey(e.date)}`));
    for (const key of total.teacherDays) {
      if (presentDays.has(key)) continue;
      const [tid, date] = key.split('|');
      const excused = excusedDays.has(key);
      both(date, (t) => (excused ? t.absentExcused++ : t.absentUnexcused++));
      const tt = teacher(tid);
      if (excused) tt.daysAbsentExcused++;
      else tt.daysAbsentUnexcused++;
    }

    // Student-days and absences. Build both sides from the same unique
    // (student, date, current class) rows so neither duplicates nor stale
    // classIds on old attendance records can inflate the numerator.
    const countedStudentDays = new Set<string>();
    const countedStudents = new Set<string>();
    for (const s of students) {
      const sid = id(s);
      const classId = classOfStudent.get(sid)!;
      if (!countedStudents.has(sid)) {
        countedStudents.add(sid);
        byClass.get(classId)!.students++;
      }
    }
    for (const day of days) {
      for (const classId of day.classIds) {
        const c = byClass.get(classId)!;
        c.days++;
      }
      for (const s of students) {
        const sid = id(s);
        const classId = classOfStudent.get(sid)!;
        if (!day.classIds.has(classId)) continue;
        const key = `${sid}|${day.date}|${classId}`;
        if (countedStudentDays.has(key)) continue;
        countedStudentDays.add(key);
        byClass.get(classId)!.studentDays++;
        both(day.date, (t) => t.studentDays++);
      }
    }
    const countedAbsences = new Set<string>();
    for (const a of absences) {
      const sid = id(a.studentId);
      const classId = classOfStudent.get(sid);
      const date = dayKey(a.date);
      if (!classId || !inScope(classId, date)) continue;
      const key = `${sid}|${date}|${classId}`;
      if (!countedStudentDays.has(key) || countedAbsences.has(key)) continue;
      countedAbsences.add(key);
      both(date, (t) => t.absences++);
      byClass.get(classId)!.studentAbsences++;
    }

    // In-lesson participation.
    for (const r of tracking) {
      const date = dayKey(r.date);
      if (!inScope(id(r.classId), date)) continue;
      both(date, (t) => {
        t.participationRows++;
        if (r.participation === true) t.participated++;
      });
    }

    // Homework, by the day it is due and the day it was handed in.
    for (const h of homework) {
      if (!inScope(h.classId, h.date)) continue;
      both(h.date, (t) => t.homeworkAssigned++);
      if (h.teacherId) teacher(h.teacherId).homeworkAssigned++;
    }
    for (const s of submissions) {
      const classId = id(s.classId);
      const date = schoolDayKey(s.createdAt);
      if (!inScope(classId, date)) continue;
      both(date, (t) => {
        t.submissions++;
        t.submitters.add(id(s.studentId));
      });
      byClass.get(classId)!.homeworkSubmissions++;
    }

    // Electronic tests: open on a day for a class in scope, and taken.
    for (const e of exams) {
      const first = schoolDayKey(e.startDate);
      const last = schoolDayKey(e.endDate);
      const examClasses = (e.classIds || []).map(id);
      for (const day of days) {
        if (day.date < first || day.date > last || !examClasses.some((c: string) => day.classIds.has(c))) continue;
        both(day.date, (t) => t.exams.add(id(e)));
        if (e.createdBy) teacher(id(e.createdBy)).exams.add(id(e));
      }
    }
    for (const r of results) {
      const sid = id(r.studentId);
      const classId = classOfStudent.get(sid)!;
      const date = schoolDayKey(r.startedAt);
      if (!inScope(classId, date)) continue;
      both(date, (t) => {
        t.attempts++;
        t.takers.add(sid);
      });
      byClass.get(classId)!.examAttempts++;
    }

    const byName = (a: { name?: string; className?: string }, b: { name?: string; className?: string }) =>
      (a.name ?? a.className ?? '').localeCompare(b.name ?? b.className ?? '', 'ar');
    return {
      data: {
        from: dayKey(period.from),
        to: dayKey(period.to),
        scope,
        days: days.length,
        // The last day included; null when none has ended yet.
        countedTo: days.length ? days[days.length - 1].date : null,
        totals: total.out(anyRemote),
        byDay: days.map((d) => ({ date: d.date, remote: d.remote, ...byDay.get(d.date)!.out(d.remote) })),
        byClass: [...byClass.values()]
          .filter((c) => c.days > 0)
          .map((c) => ({ ...c, studentAttendanceRate: rateOf(c.studentDays - c.studentAbsences, c.studentDays) }))
          .sort(byName),
        byTeacher: [...byTeacher.entries()]
          .map(([tid, t]) => ({
            teacherId: tid,
            name: teacherName.get(tid) ?? '',
            lessons: t.lessons,
            lessonsWithLink: anyRemote ? t.lessonsWithLink : null,
            daysExpected: t.days.size,
            daysCheckedIn: t.daysCheckedIn,
            daysAbsentExcused: t.daysAbsentExcused,
            daysAbsentUnexcused: t.daysAbsentUnexcused,
            remoteCheckIns: t.remoteCheckIns,
            homeworkAssigned: t.homeworkAssigned,
            examsOpen: t.exams.size,
          }))
          .sort(byName),
      },
    };
  }

  /** Homework of the period's classes, keyed by the school day it is due. */
  private async homeworkDue(period: StatsPeriod, classOids: Types.ObjectId[]) {
    const rows: any[] = await this.resources
      .find({ type: 'homework', dueAt: instantBounds(period) })
      .select('preparationId dueAt')
      .lean();
    if (!rows.length) return [];
    const preps: any[] = await this.preparations
      .find({ _id: { $in: [...new Set(rows.map((r) => id(r.preparationId)))].map((p) => new Types.ObjectId(p)) }, classId: { $in: classOids } })
      .select('classId submittedBy')
      .lean();
    const prepOf = new Map(preps.map((p) => [id(p), p]));
    return rows
      .filter((r) => prepOf.has(id(r.preparationId)))
      .map((r) => {
        const p = prepOf.get(id(r.preparationId));
        return { classId: id(p.classId), teacherId: p.submittedBy ? id(p.submittedBy) : '', date: schoolDayKey(r.dueAt) };
      });
  }
}
