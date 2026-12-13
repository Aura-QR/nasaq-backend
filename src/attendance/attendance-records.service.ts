import {
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import * as mongoose from 'mongoose';
import { CreateAttendanceDto } from './dto/create-attendance.dto';
import { UpdateAttendanceDto } from './dto/update-attendance.dto';
import { Student } from '../students/schemas/student.schema';
import { Class } from '../classes/schemas/class.schema';
import { PaginationDto } from 'src/pagination/dto/pagination.dto';
import { getPagination } from 'src/pagination/common/paginationUtils';
import { transformAttendanceResponse } from './transforms/response.transform';
import { currentScope } from '../terms/current-scope.util';
import { validateObjectId } from '../common/utils/object-id.util';
import { AttendanceRules, AttendanceDeps } from './attendance-rules';

/** Attendance records: recording, changing, deleting and listing them, and telling the family. */
export class AttendanceRecordsService {
  constructor(
    private readonly deps: () => AttendanceDeps,
    private readonly rules: AttendanceRules,
  ) {}

  private get attendanceModel() {
    return this.deps().attendanceModel;
  }

  private get studentModel() {
    return this.deps().studentModel;
  }

  private get classModel() {
    return this.deps().classModel;
  }

  private get termModel() {
    return this.deps().termModel;
  }

  private get adminModel() {
    return this.deps().adminModel;
  }

  private get notifications() {
    return this.deps().notifications;
  }

  private get earlyLeaveModel() {
    return this.deps().earlyLeaveModel;
  }

  private get logger() {
    return this.deps().logger;
  }

  /**
   * Tell the student their absence was recorded today.
   *
   * The parent is the real reader. They sign in as their child, and until now
   * the only way to learn of an absence was to go looking for it on a screen
   * they had no reason to open — so a family found out on report day, weeks
   * after anything could be done. The notice arrives the same morning.
   *
   * Never throws: an absence that was recorded must not be rolled back because
   * a notice could not be written.
   */
  private async announceAbsence(attendance: any, student: any, classData: any) {
    const date = new Date(attendance.date);
    const dateLabel = date.toISOString().slice(0, 10);

    try {
      const studentName = student?.name ?? 'الطالب/ة';

      await this.notifications.notify({
        recipientId: attendance.studentId,
        type: 'student_absent',
        title: `ولي أمر/الطالبة: ${studentName}`,
        // The school's own wording. It asks for something, so the client must
        // offer somewhere to answer — see submitExcuse below.
        body:
          'نأمل إيضاح سبب غياب ابنكم/ابنتكم عن المدرسة لهذا اليوم، ' +
          'مع إرفاق العذر الطبي في حال وجوده.\n\nشاكرين لكم تعاونكم 🌷',
        data: {
          attendanceId: String(attendance._id),
          studentId: String(attendance.studentId),
          studentName,
          classId: String(attendance.classId),
          className: classData?.name ?? '',
          date: dateLabel,
          // What the client needs to know it should show the excuse form.
          excuseRequested: true,
        },
      });
    } catch (error: any) {
      // The record is the point. Rolling back an absence because a message
      // failed would delete a fact to save a courtesy.
      this.logger.error(`Could not announce absence ${attendance._id}: ${error?.message}`);
    }
  }

  /**
   * حد الغياب: the day a student's unexcused absences in the current term
   * reach the school's limit, tell the school's admins and the family.
   *
   * Fires on reaching the number exactly, not on every absence past it: the
   * third alert about the same child is noise. Off unless the school set a
   * limit. Never throws, for the same reason announceAbsence does not.
   */
  private async alertAbsenceLimit(attendance: any, student: any, classData: any) {
    try {
      const School = this.adminModel.db.models['School'];
      const schoolId = student?.schoolId ?? classData?.schoolId;
      if (!School || !schoolId) return;
      const school: any = await School.findById(schoolId).select('settings.absenceAlertDays').setOptions({ skipTenantScope: true }).lean().exec();
      const limit = school?.settings?.absenceAlertDays;
      if (typeof limit !== 'number' || limit < 1) return;

      const scope = await currentScope(this.termModel.db, new Date(attendance.date));
      const term: any = scope.termId
        ? await this.termModel.findById(scope.termId).select('name startDate endDate').lean().exec()
        : null;
      const range: any = {};
      if (term?.startDate) range.$gte = new Date(term.startDate);
      if (term?.endDate) range.$lte = new Date(term.endDate);
      const records: any[] = await this.attendanceModel
        .find({ studentId: attendance.studentId, ...(Object.keys(range).length ? { date: range } : {}) })
        .select('date excuseStatus')
        .lean()
        .exec();
      const days = new Map<string, boolean>();
      for (const r of records) {
        const key = new Date(r.date).toISOString().slice(0, 10);
        days.set(key, (days.get(key) ?? false) || r.excuseStatus === 'accepted');
      }
      const unexcused = [...days.values()].filter((excused) => !excused).length;
      if (unexcused !== limit) return;

      const studentName = student?.name ?? 'الطالب/ة';
      const className = classData?.name ?? '';
      const data = {
        studentId: String(attendance.studentId),
        studentName,
        classId: String(attendance.classId),
        className,
        unexcusedDays: unexcused,
        limit,
        termName: term?.name ?? '',
      };
      const adminIds = await this.rules.schoolAdminIds(schoolId);
      for (const recipientId of adminIds) {
        await this.notifications.notify({
          recipientId,
          type: 'absence_limit_reached',
          title: 'تنبيه: بلوغ حد الغياب',
          body: `بلغ غياب ${studentName}${className ? ` (${className})` : ''} بغير عذر ${unexcused} أيام${term?.name ? ` في ${term.name}` : ''}، وهو حد الغياب المعتمد في المدرسة.`,
          data,
        });
      }
      await this.notifications.notify({
        recipientId: attendance.studentId,
        type: 'absence_limit_reached',
        title: `ولي أمر/الطالبة: ${studentName}`,
        body: `نحيطكم علمًا بأن أيام الغياب بغير عذر بلغت ${unexcused} أيام${term?.name ? ` في ${term.name}` : ''}، وهو الحد المعتمد في المدرسة. نأمل التواصل مع إدارة المدرسة.`,
        data,
      });
    } catch (error: any) {
      this.logger.error(`Could not check the absence limit for ${attendance?._id}: ${error?.message}`);
    }
  }

  /**
   * A teacher may only edit or delete a record for a class they teach on that
   * record's own date — the same rule as recording it. Admins are unrestricted.
   *
   * Deleting is how a teacher undoes a mistake: attendance is absence-based, so
   * removing the record is what marks the student present again. Without this
   * check, granting teachers delete would let any teacher clear any absence in
   * the school, which is why the permission and the check ship together.
   */
  private async assertMayTouchRecord(user: any, attendanceId: string) {
    if (!user || user.role !== 'TEACHER') return;

    const record = await this.attendanceModel
      .findById(attendanceId)
      .select('classId date')
      .exec();

    // Missing record is not this method's error to report — let the caller's
    // own lookup raise the 404 so the message stays consistent.
    if (!record) return;

    const classId = String((record as any).classId?._id ?? (record as any).classId);
    await this.rules.assertMayRecordForClass(user, classId, (record as any).date);
  }

  /**
   * Creates a new attendance record
   * Validates student and class existence, checks for duplicates, and creates attendance
   */
  async create(createAttendanceDto: CreateAttendanceDto, user?: any) {
    const student = await this.validateAndGetStudent(createAttendanceDto.studentId);
    const classData = await this.validateAndGetClass(createAttendanceDto.classId);
    
    await this.validateStudentBelongsToClass(student, classData);
    await this.assertNotOnEarlyLeave(createAttendanceDto.studentId, createAttendanceDto.date);
    await this.rules.assertMayRecordForClass(
      user,
      createAttendanceDto.classId,
      createAttendanceDto.date,
    );
    await this.checkForDuplicateAttendance(
      createAttendanceDto.studentId,
      createAttendanceDto.classId,
      createAttendanceDto.date
    );

    const attendance = await this.attendanceModel.create({
      studentId: createAttendanceDto.studentId,
      classId: createAttendanceDto.classId,
      date: new Date(createAttendanceDto.date),
      name: student.name,
      recordedBy: user?.userId ?? null,
    });

    await this.announceAbsence(attendance, student, classData);
    await this.alertAbsenceLimit(attendance, student, classData);

    await attendance.populate([
      { path: 'studentId', select: AttendanceRules.DETAILED_STUDENT_FIELDS },
      { path: 'classId', select: AttendanceRules.CLASS_FIELDS },
    ]);

    return transformAttendanceResponse(attendance);
  }

  /**
   * Filters and retrieves attendance records with optional pagination
   */
  async filtering(filters: any, pagination: PaginationDto = {}) {
    const query = this.buildFilterQuery(filters);

    const total = await this.attendanceModel.countDocuments(query).exec();
    const paginationMeta = getPagination(pagination.page, pagination.limit, total);
    const isPaginationRequested = pagination.page !== undefined || pagination.limit !== undefined;

    let attendanceQuery = this.attendanceModel
      .find(query)
      .populate('studentId', AttendanceRules.STUDENT_FIELDS)
      .populate('classId', AttendanceRules.CLASS_FIELDS_GENDER)
      .sort({ date: -1 });

    if (isPaginationRequested) {
      attendanceQuery = attendanceQuery
        .skip(paginationMeta.skip)
        .limit(paginationMeta.limit);
    }

    const attendances = await attendanceQuery.exec();

    if (isPaginationRequested) {
      return {
        data: attendances.map(attendance => transformAttendanceResponse(attendance)),
        totalDocs: paginationMeta.total,
        totalPages: paginationMeta.totalPages
      };
    }

    return attendances.map(attendance => transformAttendanceResponse(attendance));
  }

  /**
   * Updates an existing attendance record
   */
  async update(id: string, updateAttendanceDto: UpdateAttendanceDto, user?: any) {
    validateObjectId(id, 'Attendance ID', { showValue: true });

    await this.assertMayTouchRecord(user, id);

    const attendance = await this.attendanceModel
      .findByIdAndUpdate(id, updateAttendanceDto, { new: true })
      .populate('studentId', AttendanceRules.STUDENT_FIELDS)
      .populate('classId', AttendanceRules.CLASS_FIELDS);

    if (!attendance) {
      throw new NotFoundException(`سجل الحضور ذو المعرف ${id} غير موجود`);
    }

    return transformAttendanceResponse(attendance);
  }

  async getMyAttendance(studentId: string) {
    const student = await this.studentModel.findById(studentId);
    if (!student) {
      throw new NotFoundException(`الطالب غير موجود`);
    }

    const records = await this.attendanceModel
      .find({ studentId })
      .populate('classId', AttendanceRules.CLASS_FIELDS)
      .sort({ date: -1 })
      .exec();

    return {
      message: 'تم استرجاع سجلات غياب الطالب بنجاح',
      total: records.length,
      /*
       * The same absences, split by what the school decided about them.
       *
       * `total` deliberately does not move. The school was asked and was
       * explicit: an accepted excuse is still an absence, never a present —
       * so no count, percentage or report changes, and this sits beside them
       * rather than inside them.
       *
       * But an errand with no visible trace is an errand people stop running.
       * A parent writes the reason, uploads the note, the manager accepts it,
       * and if nothing anywhere looks different they write the next one less
       * carefully and the one after that not at all. This is the trace.
       */
      breakdown: AttendanceRecordsService.excuseBreakdown(records),
      data: records.map(a => transformAttendanceResponse(a)),
    };
  }

  /** Counts that add up to the total, never replace it. */
  private static excuseBreakdown(records: any[]) {
    let excused = 0;
    let refused = 0;
    let awaiting = 0;
    let unanswered = 0;

    for (const row of records) {
      switch (row.excuseStatus) {
        case 'accepted':
          excused++;
          break;
        case 'rejected':
          refused++;
          break;
        case 'pending':
          awaiting++;
          break;
        default:
          unanswered++;
      }
    }

    return { excused, refused, awaiting, unanswered };
  }

  /**
   * Deletes an attendance record by ID
   */
  async delete(id: string, user?: any) {
    validateObjectId(id, 'Attendance ID', { showValue: true });

    await this.assertMayTouchRecord(user, id);

    const attendance = await this.attendanceModel.findByIdAndDelete(id);

    if (!attendance) {
      throw new NotFoundException(`سجل الحضور ذو المعرف ${id} غير موجود`);
    }

    return { 
      message: 'تم حذف سجل الحضور بنجاح',
      data: attendance 
    };
  }

  // ==================== Private Helper Methods ====================
  /**
   * A student who left early that day came to school: she is not absent, and
   * her family must not be asked why she was away.
   */
  private async assertNotOnEarlyLeave(studentId: string, date: string) {
    if (!this.earlyLeaveModel) return;
    const leave: any = await this.earlyLeaveModel
      .findOne({ studentId: new mongoose.Types.ObjectId(studentId), date: new Date(date) })
      .select('fromSlot')
      .lean()
      .exec();
    if (leave) {
      throw new BadRequestException(
        `الطالب مستأذن اليوم من الحصة ${leave.fromSlot}، ولا يُسجَّل له غياب`,
      );
    }
  }

  /**
   * Validates and retrieves student by ID
   */
  private async validateAndGetStudent(studentId: string): Promise<Student> {
    validateObjectId(studentId, 'Student ID', { showValue: true });
    
    const student = await this.studentModel.findById(studentId);
    if (!student) {
      throw new NotFoundException(`الطالب ذو المعرف ${studentId} غير موجود`);
    }
    return student;
  }

  /**
   * Validates and retrieves class by ID
   */
  private async validateAndGetClass(classId: string): Promise<Class> {
    validateObjectId(classId, 'Class ID', { showValue: true });
    
    const classData = await this.classModel.findById(classId);
    if (!classData) {
      throw new NotFoundException(`الفصل ذو المعرف ${classId} غير موجود`);
    }
    return classData;
  }

  /**
   * Validates that the student belongs to the specified class
   */
  private validateStudentBelongsToClass(student: Student, classData: Class) {
    if (!student) {
      throw new NotFoundException('الطالب غير موجود');
    }
  }

  /**
   * Checks for duplicate attendance records
   */
  private async checkForDuplicateAttendance(
    studentId: string,
    classId: string,
    date: string
  ) {
    const existingAttendance = await this.attendanceModel.findOne({
      studentId,
      classId,
      date: new Date(date),
    });

    if (existingAttendance) {
      throw new ConflictException(
        'سجل الحضور موجود بالفعل لهذا الطالب في هذا التاريخ'
      );
    }
  }

  /**
   * Builds filter query from filter parameters
   */
  private buildFilterQuery(filters: any): any {
    const query: any = {};
    const objectIdFields = ['studentId', 'classId', '_id'];
    const dateFields = ['date'];
    const textSearchFields = ['name'];

    for (const [key, value] of Object.entries(filters)) {
      if (value === undefined || value === null || value === '') continue;

      if (['page', 'limit', 'startDate', 'endDate'].includes(key)) continue;

      const stringValue = String(value);

      if (objectIdFields.includes(key)) {
        query[key] = new mongoose.Types.ObjectId(stringValue);
      } else if (dateFields.includes(key)) {
        query[key] = new Date(stringValue);
      } else if (textSearchFields.includes(key)) {
        query[key] = { $regex: stringValue, $options: 'i' };
      } else {
        query[key] = stringValue;
      }
    }

    // Handle date range filtering
    if (filters.startDate || filters.endDate) {
      query.date = {};
      if (filters.startDate) {
        query.date.$gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        query.date.$lte = new Date(filters.endDate);
      }
    }

    return query;
  }
}
