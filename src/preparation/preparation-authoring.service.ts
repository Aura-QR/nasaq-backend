import { HydratedDocument } from 'mongoose';
import { CurriculumLesson } from '../curriculum/schemas/curriculum-lesson.schema';
import {
  PreparationActor,
  PreparationRequest,
  PreparationFile,
} from './preparation-types';
import {
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { CreatePreparationDto } from './dto/create-preparation.dto';
import { BulkCreatePreparationDto } from './dto/bulk-create-preparation.dto';
import * as fs from 'fs';
import * as path from 'path';
import {
  currentWeekOf,
  startOfWeek,
  toDateOnlyString,
} from './utils/week.util';
import { ACTIVITY_NOT_PREPARED } from '../subjects/activity.util';
import { PreparationRules, PreparationDeps } from './preparation-rules';

/** Creates one preparation or a validated batch, with independent uploads. */
export class PreparationAuthoringService {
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
  private get teacherModel() {
    return this.deps().teacherModel;
  }
  private get content() {
    return this.deps().content;
  }

  async create(
    createPreparationDto: CreatePreparationDto,
    userId: string,
    req: PreparationRequest,
    files?: Express.Multer.File[],
    user?: PreparationActor,
  ) {
    const lecture = await this.lectureModel.findById(
      createPreparationDto.lecture,
    );
    if (!lecture) {
      throw new NotFoundException(
        `المحاضرة ذات المعرف ${createPreparationDto.lecture} غير موجودة`,
      );
    }
    if ((await this.rules.activityLectureIds([String(lecture._id)])).size > 0) {
      throw new BadRequestException(ACTIVITY_NOT_PREPARED);
    }

    let teacherId: string;
    let teacherName: string;

    if (user?.role === 'TEACHER') {
      // teacherId is nullable — an unassigned slot belongs to nobody, so a
      // teacher cannot prepare it either. Guard before calling toString().
      if (!lecture.teacherId || lecture.teacherId.toString() !== userId) {
        throw new ForbiddenException('المدرس لا يدرس هذه المحاضرة');
      }
      const teacher = await this.teacherModel.findById(userId);
      teacherId = userId;
      teacherName = teacher.name;
    } else {
      // Every non-teacher role files on behalf of whoever teaches the slot.
      // This used to name SUPERVISOR and OWNER explicitly, so a MANAGER fell
      // through both branches and the row saved with submittedBy: null.
      if (!lecture.teacherId) {
        throw new BadRequestException(
          `الحصة ${createPreparationDto.lecture} غير مسندة إلى معلم، فلا يمكن إعداد تحضير لها`,
        );
      }
      const teacher = await this.teacherModel.findById(lecture.teacherId);
      if (!teacher) {
        throw new NotFoundException(
          `المدرس غير موجود للمحاضرة ${createPreparationDto.lecture}`,
        );
      }
      teacherId = teacher._id.toString();
      teacherName = teacher.name;
    }

    const { weekOf: requestedWeek, ...preparationFields } =
      createPreparationDto;

    const lesson: HydratedDocument<CurriculumLesson> =
      await this.content.validateReferences(
        preparationFields,
        lecture.subjectOfferingId,
      );
    if (lesson) {
      preparationFields.lessonTitle = lesson.name;
      if (preparationFields.objectives === undefined)
        preparationFields.objectives = lesson.objectives;
    }

    const savedPreparation = await new this.preparationModel({
      ...preparationFields,
      reviewStatus: 'draft',
      subject: lecture.subjectOfferingId,
      submittedBy: teacherId,
      name: teacherName,
      // Denormalised on purpose — see the note on the schema. The Friday cron
      // severs the lecture ref, so a join cannot answer "which class?" later.
      classId: lecture.classId ?? null,
      termId: lecture.termId ?? null,
      weekOf: requestedWeek ? startOfWeek(requestedWeek) : currentWeekOf(),
      isWeekEstimated: false,
    }).save();

    await this.lectureModel.findByIdAndUpdate(
      createPreparationDto.lecture,
      { $push: { preparation: savedPreparation._id } },
      { new: true },
    );

    const baseUrl =
      req?.protocol && req?.host ? `${req.protocol}://${req.host}` : '';

    if (files && files.length > 0) {
      const preparationFolder = path.join(
        './uploads/preparation',
        savedPreparation._id.toString(),
      );

      if (!fs.existsSync(preparationFolder)) {
        fs.mkdirSync(preparationFolder, { recursive: true });
      }

      const movedFiles: PreparationFile[] = [];

      for (const file of files) {
        const newPath = path.join(preparationFolder, file.filename);

        this.rules.moveFile(file.path, newPath);

        const relativePath = `/uploads/preparation/${savedPreparation._id}/${file.filename}`;
        const fullUrl = baseUrl ? `${baseUrl}${relativePath}` : relativePath;

        movedFiles.push({
          filename: file.filename,
          originalName: file.originalname,
          path: newPath,
          url: fullUrl,
          size: file.size,
        });
      }

      savedPreparation.files = movedFiles;
      await savedPreparation.save();
    }

    const populatedPreparation = await this.preparationModel
      .findById(savedPreparation._id)
      .populate({
        path: 'lecture',
        populate: {
          path: 'classId',
          select: 'name academicYearId roomNumber gender',
        },
      })
      .populate({ path: 'subject', populate: { path: 'subjectId' } })
      .populate('submittedBy', 'name email')
      .exec();

    const preparationWithUrls = this.rules.addUrlsToFiles(
      populatedPreparation,
      baseUrl,
    );

    return {
      message: 'تم إنشاء التحضير بنجاح',
      data: preparationWithUrls,
    };
  }

  /**
   * Files one preparation per lecture in a single request.
   *
   * A teacher who teaches the same subject to three classes has three lectures
   * and therefore needs three preparations — that decision stands. What they
   * should not have to do is upload the same PDF three times, once per slot,
   * twenty-four times a week.
   *
   * Validation is all-or-nothing: every lecture is checked before anything is
   * written, so a bad id in the batch does not leave half of it created.
   * Lectures that already have a preparation for the week are reported as
   * skipped rather than duplicated.
   */
  async createBulk(
    dto: BulkCreatePreparationDto,
    user: PreparationActor,
    req?: PreparationRequest,
    files?: Express.Multer.File[],
  ) {
    /*
     * Two shapes, one list.
     *
     * `lectureIds` + one `lessonTitle` covers "the same lesson to all my
     * sixth-grade sections". `items` covers the week a teacher actually
     * teaches, where six maths periods are six different lessons — which the
     * single-title form could not express at all, so a teacher preparing a
     * week had to file one at a time.
     */
    const requested: { lectureId: string; lessonId?: string }[] = dto.items
      ?.length
      ? dto.items.map((item) => ({
          lectureId: String(item.lectureId),
          lessonId: item.lessonId ? String(item.lessonId) : undefined,
        }))
      : (dto.lectureIds ?? []).map((id) => ({ lectureId: String(id) }));

    if (!requested.length) {
      throw new BadRequestException('يجب إرسال حصة واحدة على الأقل');
    }

    // Same lecture twice in one payload is a client slip, not two lessons.
    const byLectureId = new Map<
      string,
      { lectureId: string; lessonId?: string }
    >();
    for (const entry of requested) {
      if (!byLectureId.has(entry.lectureId))
        byLectureId.set(entry.lectureId, entry);
    }
    const lectureIds = [...byLectureId.keys()];
    const weekOf = dto.weekOf ? startOfWeek(dto.weekOf) : currentWeekOf();

    const lectures = await this.lectureModel
      .find({ _id: { $in: lectureIds } })
      .exec();

    const byId = new Map(lectures.map((l) => [String(l._id), l]));
    const missing = lectureIds.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw new NotFoundException(`محاضرات غير موجودة: ${missing.join(', ')}`);
    }
    if ((await this.rules.activityLectureIds(lectureIds)).size > 0) {
      throw new BadRequestException(ACTIVITY_NOT_PREPARED);
    }

    if (user?.role === 'TEACHER') {
      const notMine = lectureIds.filter(
        (id) => String(byId.get(id).teacherId ?? '') !== String(user.userId),
      );
      if (notMine.length > 0) {
        throw new ForbiddenException(
          `المدرس لا يدرس المحاضرات: ${notMine.join(', ')}`,
        );
      }
    } else {
      const unassigned = lectureIds.filter((id) => !byId.get(id).teacherId);
      if (unassigned.length > 0) {
        throw new BadRequestException(
          `حصص غير مسندة إلى معلم: ${unassigned.join(', ')}`,
        );
      }
    }

    const teacherIds = [...new Set(lectures.map((l) => String(l.teacherId)))];
    const teachers = await this.teacherModel
      .find({ _id: { $in: teacherIds } })
      .exec();
    const teacherById = new Map(teachers.map((t) => [String(t._id), t]));

    const unknownTeachers = teacherIds.filter((id) => !teacherById.has(id));
    if (unknownTeachers.length > 0) {
      throw new NotFoundException(
        `مدرسون غير موجودين: ${unknownTeachers.join(', ')}`,
      );
    }

    /*
     * Resolve every lesson before writing anything.
     *
     * validateReferences refuses a lesson that belongs to another subject or
     * grade, and each item is checked against its OWN lecture — a batch
     * spanning two subjects is normal and each half must match. Doing it up
     * front means a wrong lesson at position 30 fails the request instead of
     * leaving 29 preparations behind.
     */
    const lessonByLecture = new Map<
      string,
      HydratedDocument<CurriculumLesson>
    >();
    for (const [lectureId, entry] of byLectureId) {
      if (!entry.lessonId) continue;
      const lecture = byId.get(lectureId);
      const lesson: HydratedDocument<CurriculumLesson> =
        await this.content.validateReferences(
          { lessonId: entry.lessonId },
          lecture.subjectOfferingId,
        );
      if (lesson) lessonByLecture.set(lectureId, lesson);
    }

    // One preparation per lecture per week; a second upload is almost always a
    // double-tap, so report it instead of quietly creating a duplicate.
    const existing = await this.preparationModel
      .find({ weekOf, lecture: { $in: lectureIds } })
      .select('_id lecture')
      .lean()
      .exec();
    const existingByLecture = new Map(
      existing.map((p) => [this.rules.lectureKeyOf(p.lecture), p]),
    );

    const results: {
      lectureId: string;
      status: 'created' | 'skipped';
      preparationId: string;
      reason?: 'already_exists';
      lessonTitle?: string;
    }[] = [];
    let created = 0;

    for (const lectureId of lectureIds) {
      const lecture = byId.get(lectureId);

      const alreadyThere = existingByLecture.get(lectureId);
      if (alreadyThere) {
        results.push({
          lectureId,
          status: 'skipped',
          reason: 'already_exists',
          preparationId: String(alreadyThere._id),
        });
        continue;
      }

      const teacher = teacherById.get(String(lecture.teacherId));
      const lesson = lessonByLecture.get(lectureId);

      const saved = await new this.preparationModel({
        lecture: lectureId,
        subject: lecture.subjectOfferingId,
        submittedBy: teacher._id,
        name: teacher.name,
        // A curriculum lesson names itself, and brings the objectives the
        // school already wrote for it — which is the whole reason a teacher
        // picks one instead of typing a title.
        ...(lesson
          ? {
              lessonId: lesson._id,
              lessonTitle: lesson.name,
              objectives: lesson.objectives ?? [],
            }
          : { lessonTitle: dto.lessonTitle ?? '' }),
        classId: lecture.classId ?? null,
        termId: lecture.termId ?? null,
        weekOf,
        isWeekEstimated: false,
      }).save();

      await this.lectureModel.findByIdAndUpdate(lectureId, {
        $push: { preparation: saved._id },
      });

      if (files && files.length > 0) {
        // Copied, not moved: each preparation owns its files outright, so
        // deleting one does not empty the folders of its siblings.
        saved.files = this.copyFilesInto(saved._id.toString(), files);
        await saved.save();
      }

      created++;
      results.push({
        lectureId,
        status: 'created',
        preparationId: String(saved._id),
        lessonTitle: saved.lessonTitle || null,
      });
    }

    this.discardTempFiles(files);

    const skipped = results.length - created;

    return {
      message:
        skipped === 0
          ? `تم إنشاء ${created} تحضير`
          : `تم إنشاء ${created} تحضير، و${skipped} كان موجودًا من قبل`,
      weekOf: toDateOnlyString(weekOf),
      created,
      skipped,
      results,
    };
  }

  /** Copies the uploaded files into one preparation's own folder. */
  private copyFilesInto(preparationId: string, files: Express.Multer.File[]) {
    const folder = path.join('./uploads/preparation', preparationId);
    if (!fs.existsSync(folder)) {
      fs.mkdirSync(folder, { recursive: true });
    }

    return files.map((file) => {
      const destination = path.join(folder, file.filename);
      fs.copyFileSync(file.path, destination);
      return {
        filename: file.filename,
        originalName: file.originalname,
        path: destination,
        size: file.size,
      };
    });
  }

  /**
   * The single-create path renames the upload out of temp; the bulk path
   * copies it, so the original has to be swept up afterwards or temp grows
   * without bound.
   */
  private discardTempFiles(files?: Express.Multer.File[]) {
    for (const file of files ?? []) {
      try {
        if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
      } catch {
        // A leftover temp file is not worth failing a successful batch over.
      }
    }
  }
}
