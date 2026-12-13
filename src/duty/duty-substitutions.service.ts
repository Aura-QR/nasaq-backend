import { BadRequestException, NotFoundException } from '@nestjs/common';
import * as mongoose from 'mongoose';
import { dayKeyOrNull } from '../common/utils/calendar-day.util';
import { schoolNow } from '../teacher-attendance/teacher-presence.util';
import {
  COVER_ADMIN_ROLES,
  SubstituteType,
} from './schemas/substitution.schema';
import { CreateSubstitutionDto } from './dto/substitution.dto';
import {
  DutyCommon,
  DutyDeps,
  WEEKDAY_NAMES,
  dayStart,
  adminName,
} from './duty-common';

/** Arabic weekday names, Sunday first — «الخميس 2026-12-03». */
const WEEKDAY_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

interface ResolvedSubstitute {
  id: string;
  name: string;
  type: SubstituteType;
  role: string;
}

/** Substitutions: assigning a cover, removing it, and listing them. */
export class DutySubstitutionsService {
  constructor(
    private readonly deps: () => DutyDeps,
    private readonly common: DutyCommon,
  ) {}

  private get substitutionModel() {
    return this.deps().substitutionModel;
  }

  private get teacherModel() {
    return this.deps().teacherModel;
  }

  private get lectureModel() {
    return this.deps().lectureModel;
  }

  private get classModel() {
    return this.deps().classModel;
  }

  private get adminModel() {
    return this.deps().adminModel;
  }

  private get notifications() {
    return this.deps().notifications;
  }

  private get findSubstituteConflicts() {
    return this.deps().findSubstituteConflicts;
  }

  // ────────────────────────────────────────────────── substitutions
  async createSubstitution(dto: CreateSubstitutionDto, user: any) {
    const date = dayStart(dto.date);

    const lecture: any = await this.lectureModel
      .findById(dto.lectureId)
      .lean()
      .exec();
    if (!lecture) {
      throw new NotFoundException(`الحصة ${dto.lectureId} غير موجودة`);
    }

    // The cover must actually fall on the day being covered, or it silently
    // never applies.
    const weekday = WEEKDAY_NAMES[date.getUTCDay()];
    if (lecture.dayOfWeek !== weekday) {
      throw new BadRequestException(
        `هذه الحصة في يوم ${lecture.dayOfWeek}، والتاريخ المختار ${weekday}.`,
      );
    }

    const substitute = await this.resolveSubstitute(dto.substituteTeacherId);
    if (!substitute) {
      throw new NotFoundException(
        `البديل ${dto.substituteTeacherId} غير موجود، أو ليس معلمًا أو مساعدًا إداريًا`,
      );
    }

    if (
      lecture.teacherId &&
      String(lecture.teacherId) === String(dto.substituteTeacherId)
    ) {
      throw new BadRequestException(
        'المدرس البديل هو نفسه مدرس الحصة الأصلي.',
      );
    }

    const conflicts = await this.findSubstituteConflicts(
      date,
      dto.substituteTeacherId,
      lecture,
    );
    if (conflicts.length > 0) {
      throw new BadRequestException(
        `${substitute.name} مشغول في نفس الوقت: ${conflicts.join('، ')}`,
      );
    }

    const absentTeacher: any = lecture.teacherId
      ? await this.teacherModel
          .findById(lecture.teacherId)
          .select('name')
          .lean()
          .exec()
      : null;

    const busyMessage = `${substitute.name} مشغول في نفس الوقت: مكلّف بحصة احتياط أخرى في الخانة نفسها`;
    const saved = await this.substitutionModel
      .findOneAndUpdate(
        { date, lectureId: lecture._id },
        {
          date,
          lectureId: lecture._id,
          // Copied from the lecture so the unique index can refuse a second
          // cover for the same person in the same period.
          slot: lecture.slot,
          absentTeacherId: lecture.teacherId ?? null,
          absentTeacherName: absentTeacher?.name ?? '',
          substituteTeacherId: new mongoose.Types.ObjectId(
            dto.substituteTeacherId,
          ),
          substituteTeacherName: substitute.name,
          substituteType: substitute.type,
          substituteRole: substitute.role,
          reason: dto.reason ?? 'absent',
          notes: dto.notes ?? '',
          createdBy: user?.userId ?? null,
        },
        { new: true, upsert: true, setDefaultsOnInsert: true },
      )
      .exec()
      .catch((err: any) => {
        // Two assignments at the same moment can both pass the check above;
        // the index lets only one of them in.
        if (err?.code === 11000 && err?.keyPattern?.slot) {
          throw new BadRequestException(busyMessage);
        }
        throw err;
      });

    // The whole feature turns on this. A manager assigns cover at eight in the
    // morning; without a notice the substitute never learns of it and the
    // class sits empty.
    const classInfo: any = lecture.classId
      ? await this.classModel.findById(lecture.classId).select('name roomNumber').lean().exec()
      : null;

    // Set the day before, it has to say which day: «الخميس 2026-12-03».
    const settings = await this.common.schoolSettings(user?.schoolId);
    const ahead = date > schoolNow(settings?.timezone).date;
    await this.notifications.notify({
      recipientId: dto.substituteTeacherId,
      type: 'cover_assigned',
      title: 'لديك حصة احتياط',
      body: [
        ahead ? `${WEEKDAY_AR[date.getUTCDay()]} ${dayKeyOrNull(date)}` : dayKeyOrNull(date),
        `الحصة ${lecture.slot}`,
        classInfo?.name,
        absentTeacher?.name ? `بدلًا من ${absentTeacher.name}` : null,
      ]
        .filter(Boolean)
        .join(' · '),
      data: {
        substitutionId: String(saved._id),
        lectureId: String(lecture._id),
        date: dayKeyOrNull(date),
        slot: lecture.slot,
      },
    });

    return {
      message: `تم تكليف ${substitute.name} بالحصة`,
      data: { ...saved.toObject(), date: dayKeyOrNull(saved.date) },
    };
  }

  /**
   * A teacher, or failing that an administrative assistant (MANAGER).
   * Teachers are looked up first because nearly every cover is a teacher, and
   * an id is unique across collections. The owner, the principal
   * (SUPERVISOR) and STAFF are not substitutes.
   */
  private async resolveSubstitute(id: string): Promise<ResolvedSubstitute | null> {
    if (!mongoose.Types.ObjectId.isValid(String(id))) return null;

    const teacher: any = await this.teacherModel
      .findById(id)
      .select('name')
      .lean()
      .exec();
    if (teacher) {
      return { id: String(teacher._id), name: teacher.name ?? '', type: 'Teacher', role: 'TEACHER' };
    }

    const admin: any = await this.adminModel
      .findOne({ _id: id, role: { $in: COVER_ADMIN_ROLES } })
      .select('username fullName role')
      .lean()
      .exec();
    if (admin) {
      return { id: String(admin._id), name: adminName(admin), type: 'Admin', role: admin.role };
    }

    return null;
  }

  async removeSubstitution(id: string) {
    const removed = await this.substitutionModel.findByIdAndDelete(id).exec();
    if (!removed) {
      throw new NotFoundException(`التكليف ${id} غير موجود`);
    }

    // Being un-assigned matters as much as being assigned: a teacher who was
    // told to take a class needs telling that they no longer are.
    await this.notifications.notify({
      recipientId: (removed as any).substituteTeacherId,
      type: 'cover_removed',
      title: 'تم إلغاء حصة احتياطي',
      body: dayKeyOrNull((removed as any).date) ?? '',
      data: { date: dayKeyOrNull((removed as any).date) },
    });

    return { message: 'تم إلغاء التكليف', data: removed };
  }

  async listSubstitutions(filters: { date?: string; teacherId?: string }, user: any) {
    const query: any = { date: dayStart(filters.date ?? new Date()) };

    if (user?.role === 'TEACHER') {
      query.substituteTeacherId = user.userId;
    } else if (filters.teacherId) {
      query.substituteTeacherId = filters.teacherId;
    }

    const rows = await this.substitutionModel
      .find(query)
      .populate({
        path: 'lectureId',
        populate: [
          { path: 'classId', select: 'name roomNumber' },
          { path: 'subjectOfferingId', populate: { path: 'subjectId' } },
        ],
      })
      .lean()
      .exec();

    return rows.map((row: any) => ({ ...row, date: dayKeyOrNull(row.date) }));
  }
}
