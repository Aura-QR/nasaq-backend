import {
  WeeklyLecture,
  PreparationTeacherSummary,
  PreparationPerson,
} from './preparation-types';
import {
  PreparationActor,
  PreparationRequest,
  PreparationRecord,
} from './preparation-types';
import { currentScope, currentTermFilter } from '../terms/current-scope.util';
import { ForbiddenException } from '@nestjs/common';
import { FilterQuery } from 'mongoose';
import { Lecture } from '../lectures/schemas/lecture.schema';
import {
  isPreparationComplete,
  completionGapMessages,
} from './preparation-completion';
import {
  currentWeekOf,
  lessonDateFor,
  startOfWeek,
  toDateOnlyString,
  WEEK_DAYS,
} from './utils/week.util';
import { isActivityLecture } from '../subjects/activity.util';
import { PreparationRules, PreparationDeps } from './preparation-rules';

/** Weekly timetable coverage, including preparations missing from each slot. */
export class PreparationWeeklyService {
  constructor(
    private readonly deps: () => PreparationDeps,
    private readonly rules: PreparationRules,
  ) {}
  private get preparationModel() {
    return this.deps().preparationModel;
  }
  private get lectureModel() {
    return this.deps().lectureModel;
  }
  private get content() {
    return this.deps().content;
  }

  /**
   * The weekly review screen.
   *
   * The plain list can only show what was submitted, which is the wrong half
   * of the question when you are reviewing a week — what a manager needs to
   * see is the gaps. So this starts from the teacher's timetable and hangs
   * each preparation off its slot, leaving `null` where nothing was filed.
   *
   * With `teacherId`: that teacher's full week, day by day.
   * Without it: one summary row per teacher, for a whole-school glance.
   */
  async getWeekly(
    params: { weekOf?: string; teacherId?: string; termId?: string },
    user: PreparationActor,
    req?: PreparationRequest,
  ) {
    if (user?.role === 'STUDENT') throw new ForbiddenException();
    // A teacher asking about "the week" can only mean their own.
    const teacherId =
      user?.role === 'TEACHER' ? user.userId : params.teacherId || null;

    const weekOf = params.weekOf ? startOfWeek(params.weekOf) : currentWeekOf();

    const lectureFilter: FilterQuery<Lecture> = {};
    if (teacherId) lectureFilter.teacherId = teacherId;
    else lectureFilter.teacherId = { $ne: null };
    // The term that week falls in, within the active year — never every year.
    if (params.termId) lectureFilter.termId = params.termId;
    else
      Object.assign(
        lectureFilter,
        currentTermFilter(await currentScope(this.lectureModel.db, weekOf)),
      );

    const lectures = await this.lectureModel
      .find(lectureFilter)
      .populate<Pick<WeeklyLecture, 'classId'>>(
        'classId',
        'name roomNumber gender academicYearId',
      )
      .populate<Pick<WeeklyLecture, 'subjectOfferingId'>>({
        path: 'subjectOfferingId',
        // gradeLevelId as well as the subject: a curriculum lookup needs the
        // pair, and populating one level too shallow is how a field comes
        // back as a bare id and reads on screen as an empty column.
        populate: [
          { path: 'subjectId' },
          { path: 'gradeLevelId', select: 'name order' },
        ],
      })
      .populate<Pick<WeeklyLecture, 'teacherId'>>('teacherId', 'name email')
      .lean()
      .exec()
      // Breakfast and play are on the timetable but never prepared: counting
      // them would mark every kindergarten teacher's week as unfinished.
      .then((rows) => rows.filter((l) => !isActivityLecture(l)));

    const preparations = await this.preparationModel
      .find({
        weekOf,
        ...(teacherId ? { submittedBy: teacherId } : {}),
      })
      .lean()
      .exec();

    // A slot can only hold one preparation per week; last one filed wins.
    const byLecture = new Map<string, PreparationRecord>();
    for (const prep of preparations) {
      const key = this.rules.lectureKeyOf(prep.lecture);
      if (key) byLecture.set(key, prep as unknown as PreparationRecord);
    }

    const baseUrl =
      req?.protocol && req?.host ? `${req.protocol}://${req.host}` : '';

    /*
     * "Finished" means one thing across the product: the four requirements
     * `submit()` enforces. This used to count `reviewStatus !== 'draft'`
     * instead, so the same week could read "20 prepared" on the page and
     * "17 missing" here, and both were telling the truth about a different
     * question. One grouped query answers it for the whole week.
     */
    const counts = await this.content.resourceCounts(
      preparations.map((prep) => prep._id),
    );
    const isFinished = (prep: PreparationRecord) =>
      Boolean(prep) &&
      isPreparationComplete(prep, counts.get(String(prep._id)) ?? 0);

    if (!teacherId) {
      return this.summariseByTeacher(lectures, byLecture, weekOf, isFinished);
    }

    const days = WEEK_DAYS.map((day) => {
      const slots = lectures
        .filter((l) => l.dayOfWeek === day)
        .sort((a, b) => a.slot - b.slot)
        .map((l) => {
          const prep = byLecture.get(String(l._id));
          return {
            lectureId: String(l._id),
            slot: l.slot,
            class: l.classId
              ? {
                  _id: String(l.classId._id),
                  name: l.classId.name,
                  roomNumber: l.classId.roomNumber,
                  gender: l.classId.gender,
                }
              : null,
            /*
             * `_id` is the OFFERING, kept as it was because clients filter by
             * it. `subjectId` and `gradeLevel` are the pair a curriculum
             * lookup needs — GET /curriculum/units takes both — and without
             * them this endpoint can show a teacher her week but cannot offer
             * her the lessons in it, which is the one thing the week is for.
             */
            subject: l.subjectOfferingId
              ? {
                  _id: String(l.subjectOfferingId._id),
                  name: l.subjectOfferingId?.subjectId?.subjectName ?? null,
                  subjectId: l.subjectOfferingId?.subjectId?._id
                    ? String(l.subjectOfferingId.subjectId._id)
                    : null,
                  gradeLevel: l.subjectOfferingId?.gradeLevelId
                    ? {
                        _id: String(
                          l.subjectOfferingId.gradeLevelId._id ??
                            l.subjectOfferingId.gradeLevelId,
                        ),
                        name: l.subjectOfferingId.gradeLevelId?.name ?? null,
                      }
                    : null,
                }
              : null,
            preparation: prep
              ? {
                  ...this.rules.addUrlsToFiles(
                    { ...prep, lecture: l },
                    baseUrl,
                  ),
                  resourcesCount: counts.get(String(prep._id)) ?? 0,
                  isComplete: isFinished(prep),
                  completionGaps: completionGapMessages(
                    prep,
                    counts.get(String(prep._id)) ?? 0,
                  ),
                }
              : null,
          };
        });

      return {
        dayOfWeek: day,
        date: toDateOnlyString(lessonDateFor(weekOf, day)),
        slots,
      };
    }).filter((d) => d.slots.length > 0);

    const total = lectures.length;
    const submitted = lectures.filter((l) =>
      isFinished(byLecture.get(String(l._id))),
    ).length;

    const teacherDoc: PreparationPerson = lectures.find(
      (l) => l.teacherId && String(l.teacherId._id) === String(teacherId),
    )?.teacherId;

    return {
      weekOf: toDateOnlyString(weekOf),
      teacher: teacherDoc
        ? { _id: String(teacherDoc._id), name: teacherDoc.name }
        : { _id: String(teacherId), name: null },
      stats: {
        total,
        submitted,
        missing: total - submitted,
        draft: preparations.filter((p) => p.reviewStatus === 'draft').length,
        pending: preparations.filter((p) => p.reviewStatus === 'pending')
          .length,
        needsRevision: preparations.filter(
          (p) => p.reviewStatus === 'needs_revision',
        ).length,
      },
      days,
    };
  }

  private summariseByTeacher(
    lectures: WeeklyLecture[],
    byLecture: Map<string, PreparationRecord>,
    weekOf: Date,
    isFinished: (prep: PreparationRecord) => boolean,
  ) {
    const rows = new Map<string, any>();

    for (const lecture of lectures) {
      const teacher = lecture.teacherId;
      if (!teacher) continue;
      const id = String(teacher._id ?? teacher);

      if (!rows.has(id)) {
        rows.set(id, {
          teacher: { _id: id, name: teacher.name ?? null },
          total: 0,
          submitted: 0,
          missing: 0,
        });
      }

      const row = rows.get(id);
      row.total += 1;
      const prep = byLecture.get(String(lecture._id));
      if (isFinished(prep)) row.submitted += 1;
    }

    const teachers = [...rows.values()].map((row) => ({
      ...row,
      missing: row.total - row.submitted,
      percentage:
        row.total === 0 ? 0 : Math.round((row.submitted / row.total) * 100),
    }));

    // Worst coverage first — that is who needs following up.
    teachers.sort((a, b) => a.percentage - b.percentage);

    return {
      weekOf: toDateOnlyString(weekOf),
      teachers,
      stats: {
        total: teachers.reduce((sum, t) => sum + t.total, 0),
        submitted: teachers.reduce((sum, t) => sum + t.submitted, 0),
        missing: teachers.reduce((sum, t) => sum + t.missing, 0),
      },
    };
  }
}
