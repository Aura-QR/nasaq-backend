import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import * as mongoose from 'mongoose';
import { Model } from 'mongoose';
import { NotificationsService } from 'src/notifications/notifications.service';
import { SCHOOL_TIME_ZONE, todayAtSchool } from 'src/common/utils/school-date.util';
import { Class } from '../classes/schemas/class.schema';
import { Student } from '../students/schemas/student.schema';
import { Term } from '../terms/schemas/term.schema';
import { currentScope } from '../terms/current-scope.util';
import { CreateEarlyLeaveDto, ListEarlyLeavesQueryDto } from './dto/early-leave.dto';
import { Attendance } from './schemas/attendance.schema';
import { StudentEarlyLeave } from './schemas/student-early-leave.schema';

/** A school day as stored: midnight UTC, the same as `attendance.date`. */
export function schoolDay(raw?: string): Date {
  return new Date(`${raw || todayAtSchool()}T00:00:00.000Z`);
}

const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

/** "13:05" in Riyadh time, in Arabic-Indic digits: «١٣:٠٥». */
export function riyadhClock(at: Date): string {
  const latin = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: SCHOOL_TIME_ZONE,
  }).format(at);
  return latin.replace(/[0-9]/g, (d) => ARABIC_DIGITS[Number(d)]);
}

/**
 * «استئذان طالب»: the school lets a student leave before the day ends.
 *
 * Not an absence. She came, so there is no `attendance` row and no notice
 * asking the family why she was away — only a note to her that the school
 * recorded it. The periods from `fromSlot` on are kept by daily tracking as
 * "not in the lesson".
 */
@Injectable()
export class EarlyLeaveService {
  private readonly logger = new Logger(EarlyLeaveService.name);

  constructor(
    @InjectModel(StudentEarlyLeave.name)
    private readonly earlyLeaveModel: Model<StudentEarlyLeave>,
    @InjectModel(Attendance.name)
    private readonly attendanceModel: Model<Attendance>,
    @InjectModel(Student.name)
    private readonly studentModel: Model<Student>,
    @InjectModel(Class.name)
    private readonly classModel: Model<Class>,
    @InjectModel(Term.name)
    private readonly termModel: Model<Term>,
    private readonly notifications: NotificationsService,
  ) {}

  async create(dto: CreateEarlyLeaveDto, user: any) {
    if (!mongoose.Types.ObjectId.isValid(dto.studentId)) {
      throw new BadRequestException('معرّف الطالب غير صالح');
    }
    const student: any = await this.studentModel
      .findById(dto.studentId)
      .select('name classId isActive')
      .lean()
      .exec();
    if (!student) throw new NotFoundException('الطالب غير موجود');
    if (!student.classId) throw new BadRequestException('الطالب غير مسجّل في فصل');

    const classData: any = await this.classModel
      .findById(student.classId)
      .select('name')
      .lean()
      .exec();
    if (!classData) throw new NotFoundException('فصل الطالب غير موجود');

    const date = schoolDay(dto.date);

    const already = await this.earlyLeaveModel
      .exists({ studentId: student._id, date })
      .exec();
    if (already) throw new BadRequestException('سُجّل استئذان لهذا الطالب اليوم');

    // She may have been marked absent this morning, before she was seen.
    const absence: any = await this.attendanceModel
      .findOne({ studentId: student._id, date })
      .lean()
      .exec();
    if (absence) {
      // The family has answered this absence. Deleting the row would delete
      // their answer with it — that is for the excuses screen to settle.
      if (absence.excuseStatus != null) {
        throw new BadRequestException(
          'لولي الأمر عذر مسجّل على غياب اليوم؛ راجعه من «أعذار الغياب» أولًا',
        );
      }
      if (dto.liftAbsence !== true) {
        throw new ConflictException({
          message: 'الطالب مسجّل غائبًا اليوم. تسجيل الاستئذان يلغي هذا الغياب.',
          data: {
            absence: {
              ...(absence.recordedByName ? { recordedByName: absence.recordedByName } : {}),
              createdAt: absence.createdAt ?? null,
            },
          },
        });
      }
    }

    let leave: StudentEarlyLeave;
    try {
      leave = await this.earlyLeaveModel.create({
        studentId: student._id,
        classId: student.classId,
        date,
        fromSlot: dto.fromSlot,
        leftAt: new Date(),
        reason: dto.reason,
        pickedUpBy: dto.pickedUpBy ?? '',
        recordedBy: user?.userId ? new mongoose.Types.ObjectId(String(user.userId)) : null,
        recordedByName: user?.name ?? '',
      });
    } catch (err: any) {
      // Two people pressing the button at once: the unique index decides.
      if (err?.code === 11000) {
        throw new BadRequestException('سُجّل استئذان لهذا الطالب اليوم');
      }
      throw err;
    }

    // Only once the leave is saved, so a failed save never loses the absence.
    if (absence) {
      await this.attendanceModel
        .deleteOne({ _id: absence._id, excuseStatus: null })
        .exec();
    }

    await this.notifyStudent(leave);

    return {
      message: 'تم تسجيل الاستئذان',
      data: this.toRow(leave.toObject(), student, classData),
    };
  }

  async list(query: ListEarlyLeavesQueryDto) {
    const filter: any = { date: schoolDay(query.date) };
    if (query.classId) filter.classId = new mongoose.Types.ObjectId(query.classId);

    const leaves: any[] = await this.earlyLeaveModel
      .find(filter)
      .sort({ leftAt: -1 })
      .lean()
      .exec();

    const [students, classes] = await Promise.all([
      this.studentModel
        .find({ _id: { $in: leaves.map((l) => l.studentId) } })
        .select('name')
        .lean()
        .exec(),
      this.classModel
        .find({ _id: { $in: [...new Set(leaves.map((l) => String(l.classId)))] } })
        .select('name')
        .lean()
        .exec(),
    ]);
    const studentById = new Map(students.map((s: any) => [String(s._id), s]));
    const classById = new Map(classes.map((c: any) => [String(c._id), c]));

    return {
      message: 'تم استرجاع الاستئذانات',
      data: leaves.map((l) =>
        this.toRow(l, studentById.get(String(l.studentId)), classById.get(String(l.classId))),
      ),
    };
  }

  /** Removes the leave. An absence it lifted stays lifted — see the spec. */
  async remove(id: string) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new BadRequestException('معرّف الاستئذان غير صالح');
    }
    const leave = await this.earlyLeaveModel.findByIdAndDelete(id).exec();
    if (!leave) throw new NotFoundException('الاستئذان غير موجود');
    return { message: 'تم حذف الاستئذان', data: { _id: leave._id } };
  }

  /** The student's own leaves this school year, newest first. */
  async mine(user: any) {
    const filter: any = { studentId: new mongoose.Types.ObjectId(String(user.userId)) };

    const scope = await currentScope(this.termModel.db);
    if (scope.termIds?.length) {
      const terms: any[] = await this.termModel
        .find({ _id: { $in: scope.termIds } })
        .select('startDate endDate')
        .lean()
        .exec();
      const starts = terms.map((t) => t.startDate && new Date(t.startDate).getTime()).filter(Boolean);
      const ends = terms.map((t) => t.endDate && new Date(t.endDate).getTime()).filter(Boolean);
      if (starts.length && ends.length) {
        filter.date = { $gte: new Date(Math.min(...starts)), $lte: new Date(Math.max(...ends)) };
      }
    }

    const leaves: any[] = await this.earlyLeaveModel
      .find(filter)
      .sort({ date: -1, leftAt: -1 })
      .lean()
      .exec();

    return {
      message: 'تم استرجاع استئذاناتك',
      total: leaves.length,
      data: leaves.map((l) => ({
        _id: l._id,
        date: new Date(l.date).toISOString().slice(0, 10),
        fromSlot: l.fromSlot,
        leftAt: l.leftAt,
        reason: l.reason,
        pickedUpBy: l.pickedUpBy ?? '',
      })),
    };
  }

  private toRow(l: any, student: any, classData: any) {
    return {
      _id: l._id,
      studentId: l.studentId,
      studentName: student?.name ?? '',
      classId: l.classId,
      className: classData?.name ?? '',
      date: new Date(l.date).toISOString().slice(0, 10),
      fromSlot: l.fromSlot,
      leftAt: l.leftAt,
      reason: l.reason,
      pickedUpBy: l.pickedUpBy ?? '',
      recordedByName: l.recordedByName ?? '',
    };
  }

  /** «تم تسجيل استئذانك». Never throws: the leave is already saved. */
  private async notifyStudent(leave: StudentEarlyLeave) {
    const time = riyadhClock(new Date(leave.leftAt));
    const reason = leave.reason?.trim();
    await this.notifications.notify({
      recipientId: leave.studentId as any,
      type: 'student_early_leave',
      title: 'تم تسجيل استئذانك',
      body: `سُجّل استئذانك اليوم من الحصة ${leave.fromSlot} (${time})${reason ? ` — ${reason}` : ''}.`,
      data: {
        earlyLeaveId: String(leave._id),
        date: new Date(leave.date).toISOString().slice(0, 10),
      },
    });
  }
}
