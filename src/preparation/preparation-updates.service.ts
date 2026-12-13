import {
  PreparationActor,
  PreparationRequest,
  PreparationChanges,
  PreparationFile,
} from './preparation-types';
import {
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { HydratedDocument, Types } from 'mongoose';
import { CurriculumLesson } from '../curriculum/schemas/curriculum-lesson.schema';
import { Preparation } from './schemas/preparation.schema';
import { UpdatePreparationDto } from './dto/update-preparation.dto';
import * as fs from 'fs';
import * as path from 'path';
import { STRUCTURED_FIELDS } from './constants/preparation-constants';
import { startOfWeek } from './utils/week.util';
import { PreparationRules, PreparationDeps } from './preparation-rules';

/** Reviews, edits, deletion and file changes for existing preparations. */
export class PreparationUpdatesService {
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
   * Records the review outcome on the preparation itself, so the next time
   * you open the week you can see where you got to — and so the teacher finds
   * out their sheet was sent back, with the reason, instead of by phone.
   */
  async review(
    id: string,
    dto: { reviewStatus: string; reviewNote?: string },
    user: PreparationActor,
    req?: PreparationRequest,
  ) {
    const preparation = await this.preparationModel.findById(id);
    if (!preparation) {
      throw new NotFoundException(`التحضير ذو المعرف ${id} غير موجود`);
    }

    if (user?.role === 'TEACHER' || user?.role === 'STUDENT') {
      throw new ForbiddenException('المدرس لا يراجع تحاضيره بنفسه');
    }
    if (preparation.reviewStatus === 'draft')
      throw new BadRequestException('يجب إرسال التحضير قبل مراجعته');
    if (!['pending', 'approved', 'needs_revision'].includes(dto.reviewStatus))
      throw new BadRequestException('نتيجة المراجعة غير صحيحة');

    const updated = await this.preparationModel
      .findOneAndUpdate(
        {
          _id: id,
          reviewStatus: { $ne: 'draft' },
          $or: [
            { contentRevision: preparation.contentRevision ?? 0 },
            ...(preparation.contentRevision
              ? []
              : [{ contentRevision: { $exists: false } }]),
          ],
        },
        {
          reviewStatus: dto.reviewStatus,
          reviewNote: dto.reviewNote ?? '',
          reviewedBy: user?.userId ?? null,
          reviewedByName: user?.name ?? user?.email ?? '',
          reviewedAt: new Date(),
        },
        { new: true },
      )
      .populate('submittedBy', 'name email')
      .exec();

    if (!updated)
      throw new ConflictException(
        'تم تعديل التحضير أثناء المراجعة، أعد تحميله',
      );

    const baseUrl =
      req?.protocol && req?.host ? `${req.protocol}://${req.host}` : '';

    return {
      message: 'تم حفظ نتيجة المراجعة',
      data: this.rules.addUrlsToFiles(updated, baseUrl),
    };
  }

  async update(
    id: string,
    updatePreparationDto: UpdatePreparationDto,
    req: PreparationRequest,
    files?: Express.Multer.File[],
    user?: PreparationActor,
  ) {
    const changes: PreparationChanges = updatePreparationDto;
    const preparation = await this.preparationModel.findById(id);
    if (!preparation) {
      throw new NotFoundException(`التحضير ذو المعرف ${id} غير موجود`);
    }

    this.rules.assertCanMutate(preparation, user, 'تحديث');

    let targetSubject: Preparation['subject'] = preparation.subject;
    if (updatePreparationDto.lecture) {
      const target = await this.lectureModel.findById(
        updatePreparationDto.lecture,
      );
      if (!target) throw new NotFoundException('المحاضرة غير موجودة');
      targetSubject = target.subjectOfferingId;
    }
    const merged = { ...preparation.toObject(), ...updatePreparationDto };
    const lesson: HydratedDocument<CurriculumLesson> =
      await this.content.validateReferences(merged, targetSubject);
    if (lesson && updatePreparationDto.lessonId !== undefined) {
      updatePreparationDto.lessonTitle = lesson.name;
      if (
        updatePreparationDto.objectives === undefined &&
        String(preparation.lessonId) !== String(lesson._id)
      )
        updatePreparationDto.objectives = lesson.objectives;
    }

    if (updatePreparationDto.lecture) {
      const newLecture = await this.lectureModel.findById(
        updatePreparationDto.lecture,
      );
      if (!newLecture) {
        throw new NotFoundException(
          `المحاضرة ذات المعرف ${updatePreparationDto.lecture} غير موجودة`,
        );
      }

      if (
        user?.role === 'TEACHER' &&
        String(newLecture.teacherId ?? '') !== user.userId
      ) {
        // teacherId is nullable, so .toString() on it turned an unassigned
        // slot into a 500 instead of a refusal.
        throw new ForbiddenException('المدرس لا يدرس هذه المحاضرة');
      }

      // After the Friday cron, `lecture` is a snapshot object rather than an
      // id. Calling .toString() on it yields "[object Object]", which never
      // matches — so the old id was then passed to findByIdAndUpdate as an
      // object and threw a CastError.
      const previousLectureId = this.rules.lectureKeyOf(preparation.lecture);

      if (previousLectureId !== updatePreparationDto.lecture) {
        if (previousLectureId) {
          await this.lectureModel.findByIdAndUpdate(previousLectureId, {
            $pull: { preparation: id },
          });
        }

        await this.lectureModel.findByIdAndUpdate(
          updatePreparationDto.lecture,
          { $push: { preparation: id } },
        );
      }

      updatePreparationDto['subject'] = newLecture.subjectOfferingId;
      // Moving to another lecture moves the class and term with it.
      updatePreparationDto['classId'] = newLecture.classId ?? null;
      updatePreparationDto['termId'] = newLecture.termId ?? null;
    }

    if (updatePreparationDto.weekOf) {
      changes.weekOf = startOfWeek(updatePreparationDto.weekOf);
      updatePreparationDto['isWeekEstimated'] = false;
    }

    const baseUrl =
      req?.protocol && req?.host ? `${req.protocol}://${req.host}` : '';

    if (files && files.length > 0) {
      const preparationFolder = path.join('./uploads/preparation', id);
      if (fs.existsSync(preparationFolder)) {
        fs.rmSync(preparationFolder, { recursive: true, force: true });
      }

      fs.mkdirSync(preparationFolder, { recursive: true });

      const newFiles: PreparationFile[] = [];

      for (const file of files) {
        const newPath = path.join(preparationFolder, file.filename);

        this.rules.moveFile(file.path, newPath);

        newFiles.push({
          filename: file.filename,
          originalName: file.originalname,
          path: newPath,
          size: file.size,
        });
      }

      updatePreparationDto['files'] = newFiles;
    }

    const touchesContent =
      STRUCTURED_FIELDS.some(
        (key) => updatePreparationDto[key] !== undefined,
      ) ||
      updatePreparationDto.weekOf !== undefined ||
      updatePreparationDto['files'] !== undefined ||
      updatePreparationDto.lecture !== undefined ||
      updatePreparationDto.lessonTitle !== undefined;

    const updatedPreparation = await this.preparationModel
      .findByIdAndUpdate(
        id,
        {
          ...updatePreparationDto,
          ...(touchesContent ? this.rules.reviewResetFor() : {}),
          ...(touchesContent ? { $inc: { contentRevision: 1 } } : {}),
        },
        { new: true },
      )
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
      updatedPreparation,
      baseUrl,
    );

    return {
      message: 'تم تحديث التحضير بنجاح',
      data: preparationWithUrls,
    };
  }

  async delete(id: string, user?: PreparationActor) {
    const preparation = await this.preparationModel.findById(id);
    if (!preparation) {
      throw new NotFoundException(`التحضير ذو المعرف ${id} غير موجود`);
    }

    this.rules.assertCanMutate(preparation, user, 'حذف');

    /*
     * Detach from the lecture only when there is still a lecture to detach
     * from. An archived row holds a snapshot object here, and handing that to
     * findByIdAndUpdate raises a CastError — which reached the client as
     * "صيغة المعرف غير صحيحة" and made exactly the rows a manager most wants
     * to clear away the ones that could not be deleted, by API or by the
     * trash button.
     */
    const lectureRef = preparation.lecture as unknown as Types.ObjectId;
    const hasLectureRef =
      Types.ObjectId.isValid(lectureRef) && String(lectureRef).length === 24;

    if (hasLectureRef) {
      await this.lectureModel.findByIdAndUpdate(
        lectureRef,
        { $pull: { preparation: id } },
        { new: true },
      );
    }

    await this.preparationModel.findByIdAndDelete(id);
    await this.content.deleteResources(id);

    /*
     * Files last. This used to run first, so a failure anywhere below it —
     * the CastError above, most of all — destroyed the uploads and left the
     * row behind pointing at them. Deleting the row is the step that must
     * succeed; the folder is cleanup.
     */
    const preparationFolder = path.join('./uploads/preparation', id);
    if (fs.existsSync(preparationFolder)) {
      fs.rmSync(preparationFolder, { recursive: true, force: true });
    }

    return {
      message: `تم حذف التحضير ذو المعرف ${id} بنجاح`,
      data: preparation,
    };
  }

  async addFiles(
    id: string,
    req: PreparationRequest,
    files?: Express.Multer.File[],
    user?: PreparationActor,
  ) {
    const preparation = await this.preparationModel.findById(id);
    if (!preparation) {
      throw new NotFoundException(`التحضير ذو المعرف ${id} غير موجود`);
    }

    this.rules.assertCanMutate(preparation, user, 'إضافة ملفات ل');

    const baseUrl =
      req?.protocol && req?.host ? `${req.protocol}://${req.host}` : '';

    if (!files || files.length === 0) {
      throw new BadRequestException('لم يتم توفير ملفات');
    }

    const preparationFolder = path.join('./uploads/preparation', id);

    if (!fs.existsSync(preparationFolder)) {
      fs.mkdirSync(preparationFolder, { recursive: true });
    }

    const existingFiles = preparation.files || [];

    for (const file of files) {
      const newPath = path.join(preparationFolder, file.filename);

      this.rules.moveFile(file.path, newPath);

      existingFiles.push({
        filename: file.filename,
        originalName: file.originalname,
        path: newPath,
        size: file.size,
      });
    }

    preparation.files = existingFiles;
    Object.assign(preparation, this.rules.reviewResetFor());
    preparation.contentRevision = (preparation.contentRevision ?? 0) + 1;
    await preparation.save();

    const updatedPreparation = await this.preparationModel
      .findById(id)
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
      updatedPreparation,
      baseUrl,
    );

    return {
      message: 'تم إضافة الملفات بنجاح',
      data: preparationWithUrls,
    };
  }

  async removeFile(
    id: string,
    filename: string,
    user?: PreparationActor,
    req?: PreparationRequest,
  ) {
    const preparation = await this.preparationModel.findById(id);
    if (!preparation) {
      throw new NotFoundException(`التحضير ذو المعرف ${id} غير موجود`);
    }

    this.rules.assertCanMutate(preparation, user, 'إزالة ملفات من');

    const fileIndex = preparation.files.findIndex(
      (file) => file.filename === filename,
    );

    if (fileIndex === -1) {
      throw new NotFoundException(`الملف ${filename} غير موجود في التحضير`);
    }

    const fileToRemove = preparation.files[fileIndex];
    const filePath = fileToRemove.path;

    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    preparation.files.splice(fileIndex, 1);
    Object.assign(preparation, this.rules.reviewResetFor());
    preparation.contentRevision = (preparation.contentRevision ?? 0) + 1;
    await preparation.save();

    const baseUrl =
      req?.protocol && req?.host ? `${req.protocol}://${req.host}` : '';

    const updatedPreparation = await this.preparationModel
      .findById(id)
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
      updatedPreparation,
      baseUrl,
    );

    return {
      message: `تم إزالة الملف ${filename} بنجاح`,
      data: preparationWithUrls,
    };
  }
}
