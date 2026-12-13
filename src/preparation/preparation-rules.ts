import {
  PreparationActor,
  PreparationRecord,
  PreparationFile,
  PreparationPresentation,
  SerializedPreparation,
  PreparationLecture,
  PreparationClass,
} from './preparation-types';
import { ForbiddenException } from '@nestjs/common';
import { Model } from 'mongoose';
import { Preparation } from './schemas/preparation.schema';
import { Lecture } from '../lectures/schemas/lecture.schema';
import { Teacher } from '../teachers/schemas/teacher.schema';
import * as fs from 'fs';
import { PreparationContentService } from './preparation-content.service';
import { lessonDateFor, toDateOnlyString } from './utils/week.util';
import { isActivityLecture } from '../subjects/activity.util';

export interface PreparationDeps {
  preparationModel: Model<Preparation>;
  lectureModel: Model<Lecture>;
  teacherModel: Model<Teacher>;
  content: PreparationContentService;
}

export class PreparationRules {
  constructor(private readonly deps: () => PreparationDeps) {}
  private get lectureModel() {
    return this.deps().lectureModel;
  }

  /**
   * Clears a review once the thing that was reviewed changes.
   *
   * Without this, a teacher could upload, get approved, then swap the PDF —
   * and the row would still read "approved" while pointing at a file nobody
   * ever looked at. Any content change returns it to draft for explicit resubmission.
   */
  reviewResetFor() {
    return {
      reviewStatus: 'draft',
      reviewedBy: null,
      reviewedByName: '',
      reviewedAt: null,
      reviewNote: '',
    };
  }

  assertCanMutate(
    preparation: Pick<Preparation, 'submittedBy'>,
    user: PreparationActor,
    action: string,
  ) {
    if (user?.role === 'STUDENT') throw new ForbiddenException();
    if (user?.role !== 'TEACHER') return;

    const owner = preparation?.submittedBy;
    if (!owner || owner.toString() !== user.userId) {
      throw new ForbiddenException(`ليس مسموحاً لك ب${action} هذا التحضير`);
    }
  }

  moveFile(source: string, destination: string) {
    try {
      fs.renameSync(source, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      fs.copyFileSync(source, destination);
      fs.unlinkSync(source);
    }
  }

  addUrlsToFiles(
    preparation: Preparation | PreparationRecord,
    baseUrl: string,
  ): SerializedPreparation {
    // Mongoose documents and archived lean rows share the same presentation.
    const source = preparation as PreparationRecord & {
      toObject?: () => PreparationRecord;
    };
    const prepObj: PreparationPresentation =
      typeof source.toObject === 'function' ? source.toObject() : source;

    if (prepObj.files && prepObj.files.length > 0) {
      prepObj.files = prepObj.files.map((file: PreparationFile) => {
        const relativePath = `/uploads/preparation/${prepObj._id}/${file.filename}`;
        const fullUrl = baseUrl ? `${baseUrl}${relativePath}` : relativePath;
        return {
          ...file,
          url: fullUrl,
        };
      });
    }

    /*
     * The class can arrive by either road: through the lecture (live rows and
     * archived snapshots both nest it), or through the row's own denormalised
     * classId. Take whichever resolved.
     */
    const lecture = prepObj.lecture as PreparationLecture;
    const ownClassRef = prepObj.classId as PreparationClass;
    const lectureClass =
      lecture &&
      typeof lecture.classId === 'object' &&
      (lecture.classId as PreparationClass)?._id
        ? (lecture.classId as PreparationClass)
        : null;

    const ownClass =
      typeof ownClassRef === 'object' && ownClassRef?._id ? ownClassRef : null;

    const classData = lectureClass ?? ownClass;

    if (classData) {
      // `name` was selected by every populate above and then dropped here, so
      // the class the client got had no way to identify itself. `academicYear`
      // is not a field on Class — it is `academicYearId` — so it was always
      // undefined; passing it on made the label look empty rather than wrong.
      prepObj.roomNumber = classData.roomNumber;
      prepObj.gender = classData.gender;
      prepObj.class = {
        _id: classData._id,
        name: classData.name ?? null,
        academicYearId: classData.academicYearId ?? null,
        gender: classData.gender,
        roomNumber: classData.roomNumber,
      };

      if (lectureClass) {
        prepObj.lecture = {
          ...lecture,
          classId: classData._id.toString(),
        };
      }

      prepObj.classId =
        typeof ownClassRef === 'object' && ownClassRef?._id
          ? ownClassRef._id.toString()
          : prepObj.classId;
    }

    // The teacher picks a week; the day comes from the lecture. Surfacing the
    // resolved date means no client has to know that rule.
    const dayOfWeek =
      prepObj.lecture && typeof prepObj.lecture === 'object'
        ? lecture.dayOfWeek
        : null;
    prepObj.weekOf = toDateOnlyString(prepObj.weekOf as Date);
    prepObj.lessonDate = toDateOnlyString(
      lessonDateFor(
        prepObj.weekOf ? new Date(`${prepObj.weekOf}T00:00:00.000Z`) : null,
        dayOfWeek,
      ),
    );

    return prepObj as SerializedPreparation;
  }

  /** Which of these lectures are activity periods (no preparation). */
  async activityLectureIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.lectureModel
      .find({ _id: { $in: ids } })
      .select('subjectOfferingId')
      .populate({
        path: 'subjectOfferingId',
        select: 'subjectId',
        populate: { path: 'subjectId', select: 'isActivity' },
      })
      .lean()
      .exec();
    return new Set(rows.filter(isActivityLecture).map((l) => String(l._id)));
  }

  /**
   * `preparation.lecture` is an ObjectId until the Friday cleanup cron
   * replaces it with a snapshot object — both shapes point at the same
   * lecture, so both have to resolve to the same key.
   */
  lectureKeyOf(lecture: unknown): string | null {
    if (!lecture) return null;
    if (typeof lecture === 'object') {
      const snapshot = lecture as { _id?: unknown };
      return snapshot._id ? String(snapshot._id) : null;
    }
    return String(lecture);
  }
}
