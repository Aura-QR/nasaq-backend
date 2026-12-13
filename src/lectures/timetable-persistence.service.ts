import { BadRequestException } from '@nestjs/common';
import * as mongoose from 'mongoose';
import { schoolNow } from '../teacher-attendance/teacher-presence.util';
import { TimetableDeps } from './timetable-dependencies';
import {
  ExistingLecture,
  Placement,
  TimetableId,
  TimetableWriteFailure,
} from './timetable-types';

export class TimetablePersistenceService {
  constructor(private readonly deps: () => TimetableDeps) {}
  private get lectureModel() {
    return this.deps().lectureModel;
  }
  private get substitutionModel() {
    return this.deps().substitutionModel;
  }
  private get schoolModel() {
    return this.deps().schoolModel;
  }
  async commit(
    placements: Placement[],
    existing: ExistingLecture[],
    onExisting: string,
    schoolId: TimetableId,
    termObjectId: mongoose.Types.ObjectId,
  ) {
    // ---------------------------------------------------------------- commit
    const touchedClasses = [...new Set(placements.map((p) => p.classId))].map(
      (id) => new mongoose.Types.ObjectId(id),
    );

    let deleted = 0;
    if (onExisting === 'replace' && touchedClasses.length > 0) {
      if (this.substitutionModel) {
        const touched = new Set(touchedClasses.map(String));
        const replacedLectureIds = existing
          .filter((lecture) => touched.has(String(lecture.classId)))
          .map((lecture) => lecture._id);
        if (replacedLectureIds.length) {
          const school = await this.schoolModel
            .findById(schoolId)
            .select('settings.timezone')
            .lean()
            .exec();
          const today = schoolNow(school?.settings?.timezone).date;
          const covers = await this.substitutionModel
            .find({
              lectureId: { $in: replacedLectureIds },
              date: { $gte: today },
            })
            .select('date substituteTeacherName substituteTeacherId')
            .lean()
            .exec();
          if (covers.length) {
            const instructions = covers
              .map((cover) => {
                const date = new Date(cover.date).toISOString().slice(0, 10);
                const substitute =
                  cover.substituteTeacherName ||
                  String(cover.substituteTeacherId || 'بديل غير معروف');
                return `${date} (${substitute})`;
              })
              .join('، ');
            throw new BadRequestException(
              `لا يمكن استبدال الجدول وللحصة تكليف احتياطي قادم. أعد تكليف التغطية أولاً: ${instructions}`,
            );
          }
        }
      }
      const result = await this.lectureModel.deleteMany({
        termId: termObjectId,
        classId: { $in: touchedClasses },
      });
      deleted = result.deletedCount ?? 0;
    }

    let written = 0;
    const failures: TimetableWriteFailure[] = [];

    // One at a time, not insertMany: an ordered insertMany stops at the first
    // rejection and an unordered one hides which rows failed. Here a conflict
    // costs one period, and the report says which.
    for (const placement of placements) {
      try {
        await this.lectureModel.create({
          classId: new mongoose.Types.ObjectId(placement.classId),
          subjectOfferingId: new mongoose.Types.ObjectId(
            placement.subjectOfferingId,
          ),
          termId: termObjectId,
          teacherId: placement.teacherId
            ? new mongoose.Types.ObjectId(placement.teacherId)
            : null,
          dayOfWeek: placement.dayOfWeek,
          slot: placement.slot,
          preparation: [],
        });
        written++;
      } catch (error: unknown) {
        const failure = error as { code?: number; message?: string };
        failures.push({
          className: placement.className,
          subjectName: placement.subjectName,
          dayOfWeek: placement.dayOfWeek,
          slot: placement.slot,
          reason:
            failure?.code === 11000
              ? 'conflict'
              : (failure?.message ?? 'unknown'),
        });
      }
    }

    return { deleted, written, failures };
  }
}
