import { currentScope, currentTermFilter, pickCurrentTerm, termIdsOfYear, yearTermFilter } from '../terms/current-scope.util';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as mongoose from 'mongoose';
import { CreateLectureDto } from './dto/create-lecture.dto';
import { UpdateLectureDto } from './dto/update-lecture.dto';
import { Lecture } from './schemas/lecture.schema';
import { Preparation } from '../preparation/schemas/preparation.schema';
import { startOfWeek, currentWeekOf } from '../preparation/utils/week.util';
import { Class } from '../classes/schemas/class.schema';
import { Teacher } from '../teachers/schemas/teacher.schema';
import { Student } from 'src/students/schemas/student.schema';
import { SubjectOffering } from '../subject-offerings/schemas/subject-offering.schema';
import { TeacherAssignment } from '../teacher-assignments/schemas/teacher-assignment.schema';
import { Term } from '../terms/schemas/term.schema';
import { Substitution } from '../duty/schemas/substitution.schema';
import { School } from '../platform/schools/schemas/school.schema';
import { tenantLocalStorage } from '../tenancy/tenant-storage';
import { schoolNow } from '../teacher-attendance/teacher-presence.util';

@Injectable()
export class LecturesService {
  constructor(
    @InjectModel(Lecture.name) private readonly lectureModel: Model<Lecture>,
    @InjectModel(Class.name) private readonly classModel: Model<Class>,
    @InjectModel(Teacher.name) private readonly teacherModel: Model<Teacher>,
    @InjectModel(Student.name) private readonly studentModel: Model<Student>,
    @InjectModel(SubjectOffering.name) private readonly subjectOfferingModel: Model<SubjectOffering>,
    @InjectModel(TeacherAssignment.name) private readonly teacherAssignmentModel: Model<TeacherAssignment>,
    @InjectModel(Term.name) private readonly termModel: Model<Term>,
    @InjectModel(Preparation.name)
    private readonly preparationModel: Model<Preparation>,
    @Optional()
    @InjectModel(Substitution.name)
    private readonly substitutionModel?: Model<Substitution>,
    @Optional()
    @InjectModel(School.name)
    private readonly schoolModel?: Model<School>,
  ) {}

  async create(createLectureDto: CreateLectureDto) {
    const { classId, subjectOfferingId, termId, teacherId, dayOfWeek, slot } = createLectureDto;

    // Check if slot in class is already booked for this term
    const classConflict = await this.lectureModel.findOne({
      classId: new mongoose.Types.ObjectId(classId),
      dayOfWeek,
      slot,
      termId: new mongoose.Types.ObjectId(termId),
    }).exec();

    if (classConflict) {
      throw new ConflictException(
        `Class already has a lecture scheduled on ${dayOfWeek} at slot ${slot} in this term`,
      );
    }

    // If teacher is provided, check for teacher double-booking
    if (teacherId) {
      const teacherConflict = await this.lectureModel.findOne({
        teacherId: new mongoose.Types.ObjectId(teacherId),
        dayOfWeek,
        slot,
        termId: new mongoose.Types.ObjectId(termId),
      }).exec();

      if (teacherConflict) {
        throw new ConflictException(
          `Teacher is already teaching another class on ${dayOfWeek} at slot ${slot} in this term`,
        );
      }
    }

    const newLecture = new this.lectureModel({
      classId: new mongoose.Types.ObjectId(classId),
      subjectOfferingId: new mongoose.Types.ObjectId(subjectOfferingId),
      termId: new mongoose.Types.ObjectId(termId),
      teacherId: teacherId ? new mongoose.Types.ObjectId(teacherId) : null,
      dayOfWeek,
      slot,
    });

    await newLecture.save();
    return this.findOne(newLecture._id.toString());
  }

  /**
   * Which terms a list covers when the caller did not name one.
   *
   * A named term wins; then a named year (validated within the school); then
   * a class, which belongs to one year already. Otherwise the current year —
   * this used to be every year, so a teacher's lectures mixed last year's
   * classes with this year's.
   *
   * Within the year, its current term: a timetable is one term's week, and
   * once term two is set up beside term one, both together show every period
   * twice. A year whose current term has no timetable yet keeps showing the
   * one it has.
   */
  private async termScope(termId?: string, classId?: string, academicYearId?: string) {
    if (termId) {
      if (!mongoose.Types.ObjectId.isValid(termId)) throw new BadRequestException('معرّف الفصل الدراسي غير صالح');
      return { termId: new mongoose.Types.ObjectId(termId) };
    }
    if (academicYearId) {
      return { termId: { $in: await termIdsOfYear(this.lectureModel.db, academicYearId) } };
    }
    if (classId) return this.classTermFilter(classId);
    const scope = await currentScope(this.lectureModel.db);
    if (scope.termId && (await this.lectureModel.exists({ termId: scope.termId }))) {
      return { termId: scope.termId };
    }
    return yearTermFilter(scope);
  }

  /** The current term of the class's own year, when the class has periods in it. */
  private async classTermFilter(classId: string): Promise<Record<string, any>> {
    const classOid = new mongoose.Types.ObjectId(classId);
    const terms: any[] = await this.lectureModel.distinct('termId', { classId: classOid });
    if (terms.length <= 1) return {};
    const rows = await this.termModel
      .find({ _id: { $in: terms } })
      .select('_id status startDate endDate order')
      .lean()
      .exec();
    const current = pickCurrentTerm(rows);
    return current ? { termId: current._id } : {};
  }

  async findAll(
    termId?: string,
    classId?: string,
    teacherId?: string,
    dayOfWeek?: string,
    slot?: number | string,
    academicYearId?: string,
    termFilter?: Record<string, any>,
  ) {
    const filter: any = termFilter ?? (await this.termScope(termId, classId, academicYearId));
    if (classId) filter.classId = new mongoose.Types.ObjectId(classId);
    if (teacherId) filter.teacherId = new mongoose.Types.ObjectId(teacherId);

    // dayOfWeek is stored lowercase ('sunday'). Normalise so a caller sending
    // 'Sunday' does not silently match nothing.
    if (dayOfWeek) filter.dayOfWeek = String(dayOfWeek).toLowerCase();

    // slot arrives as a query string. Number('') is 0, so guard on '' explicitly
    // rather than relying on falsiness.
    if (slot !== undefined && slot !== null && String(slot) !== '') {
      const n = Number(slot);
      if (!Number.isNaN(n)) filter.slot = n;
    }

    return this.lectureModel
      .find(filter)
      .populate('classId', 'name roomNumber gender')
      .populate({
        path: 'subjectOfferingId',
        populate: [
          { path: 'subjectId', select: 'subjectName subjectCode isActivity assessmentType' },
          { path: 'gradeLevelId', select: 'name order' },
        ],
      })
      .populate('teacherId', 'name email phoneNumber')
      .populate('termId', 'name order status academicYearId')
      .sort({ dayOfWeek: 1, slot: 1 })
      .exec();
  }

  /**
   * The caller's own timetable. Never accepts a teacherId — the id is taken from
   * the token, so one teacher cannot read another's schedule.
   */
  async findMyTeacherLectures(teacherId: string, termId?: string, academicYearId?: string) {
    // The current term by default: a timetable is one term's week.
    const termFilter =
      termId || academicYearId ? undefined : currentTermFilter(await currentScope(this.lectureModel.db));
    return this.findAll(termId, undefined, teacherId, undefined, undefined, academicYearId, termFilter);
  }

  /**
   * A student's own timetable, resolved through their active enrollment:
   * student -> classId -> the lectures scheduled for that class.
   */
  async findMyStudentLectures(
    studentId: string,
    termId?: string,
    weekOf?: string,
  ) {
    const student = await this.studentModel
      .findById(studentId)
      .select('classId')
      .exec();

    if (!student) {
      throw new NotFoundException('الطالب غير موجود');
    }
    if (!student.classId) {
      throw new BadRequestException('الطالب غير مسجل في أي فصل');
    }

    const termFilter = termId ? undefined : currentTermFilter(await currentScope(this.lectureModel.db));
    const lectures = await this.findAll(
      termId,
      student.classId.toString(),
      undefined,
      undefined,
      undefined,
      undefined,
      termFilter,
    );

    return this.withWeeksPreparation(lectures, weekOf);
  }

  /**
   * Replaces each lecture's `preparation` with the one for the week asked for.
   *
   * `Lecture.preparation` accumulates: every preparation ever filed for that
   * period, across every week, pushed in creation order. The clients read
   * `preparation[0]` and open it, which is right only while a period has been
   * prepared once.
   *
   * It stopped being right as soon as a teacher prepared a period for two
   * weeks. A period carrying [3 Oct draft, 26 Sept submitted] handed the
   * student the draft — and a draft is not visible to a student, so the
   * lesson she could have read answered «التحضير غير موجود».
   *
   * Resolving it here rather than in each client keeps the web and the phone
   * from each inventing their own rule, and keeps the array itself intact for
   * the teacher and office views that legitimately want the history.
   */
  private async withWeeksPreparation(lectures: any[], weekOf?: string) {
    const week = weekOf ? startOfWeek(weekOf) : currentWeekOf();

    const ids = lectures.flatMap((lecture: any) =>
      Array.isArray(lecture.preparation) ? lecture.preparation : [],
    );
    if (!ids.length) return lectures;

    const forWeek = await this.preparationModel
      .find({ _id: { $in: ids }, weekOf: week })
      .select('_id')
      .lean()
      .exec();

    const keep = new Set(forWeek.map((row: any) => String(row._id)));

    return lectures.map((lecture: any) => {
      const row =
        typeof lecture.toObject === 'function' ? lecture.toObject() : lecture;
      const mine = (Array.isArray(row.preparation) ? row.preparation : []).filter(
        (id: any) => keep.has(String(id)),
      );
      // An empty array rather than a dropped field: the clients test for a
      // first element, and a missing key reads the same as "not prepared".
      return { ...row, preparation: mine };
    });
  }

  async findOne(id: string) {
    const lecture = await this.lectureModel
      .findById(id)
      .populate('classId', 'name roomNumber gender')
      .populate({
        path: 'subjectOfferingId',
        populate: [
          { path: 'subjectId', select: 'subjectName subjectCode isActivity assessmentType' },
          { path: 'gradeLevelId', select: 'name order' },
        ],
      })
      .populate('teacherId', 'name email phoneNumber')
      .populate('termId', 'name order status academicYearId')
      .exec();

    if (!lecture) {
      throw new NotFoundException(`Lecture with ID ${id} not found`);
    }
    return lecture;
  }

  private async todayStart(): Promise<Date> {
    const schoolId = tenantLocalStorage.getStore()?.schoolId;
    const school: any = schoolId && this.schoolModel
      ? await this.schoolModel
          .findById(schoolId)
          .select('settings.timezone')
          .lean()
          .exec()
      : null;
    return schoolNow(school?.settings?.timezone).date;
  }

  private async futureCovers(lectureId: string): Promise<any[]> {
    if (!this.substitutionModel) return [];
    const today = await this.todayStart();
    return this.substitutionModel
      .find({ lectureId: new mongoose.Types.ObjectId(lectureId), date: { $gte: today } })
      .select('date slot substituteTeacherId substituteTeacherName substituteType')
      .lean()
      .exec();
  }

  private describeCovers(covers: any[]): string {
    return covers
      .map((cover) => {
        const date = cover.date ? new Date(cover.date).toISOString().slice(0, 10) : 'تاريخ غير معروف';
        const name = cover.substituteTeacherName || String(cover.substituteTeacherId || 'بديل غير معروف');
        return `${date} (${name})`;
      })
      .join('، ');
  }

  private refuseCoveredScheduleChange(covers: any[]): never {
    throw new BadRequestException(
      `لا يمكن تغيير يوم أو فصل أو مدرس الحصة ولها تكليف احتياطي قادم. أعد تكليف التغطية أولاً: ${this.describeCovers(covers)}`,
    );
  }

  private async assertNoCoverAtDestination(
    lectureId: string,
    lectureTeacherId: string,
    dayOfWeek: string,
    slot: number,
    termId: string,
    covers: any[],
  ) {
    if (!this.substitutionModel) return;
    for (const cover of covers) {
      const substituteId = String(cover.substituteTeacherId ?? '');
      if (!substituteId) continue;
      const substituteType = cover.substituteType || 'Teacher';

      const label = this.describeCovers([cover]);
      if (substituteType === 'Teacher') {
        if (lectureTeacherId && lectureTeacherId === substituteId) {
          throw new BadRequestException(`لا يمكن نقل الحصة إلى هذه الخانة؛ أعد تكليف التغطية: ${label}`);
        }

        const ownLecture = await this.lectureModel
          .findOne({
            _id: { $ne: new mongoose.Types.ObjectId(lectureId) },
            teacherId: new mongoose.Types.ObjectId(substituteId),
            dayOfWeek,
            slot,
            termId: new mongoose.Types.ObjectId(termId),
          })
          .select('_id')
          .lean()
          .exec();
        if (ownLecture) {
          throw new BadRequestException(`البديل لديه حصة في الخانة الجديدة؛ أعد تكليف التغطية: ${label}`);
        }
      }

      const otherCovers: any[] = await this.substitutionModel
        .find({
          date: cover.date,
          substituteTeacherId: new mongoose.Types.ObjectId(substituteId),
          lectureId: { $ne: new mongoose.Types.ObjectId(lectureId) },
        })
        .select('lectureId slot')
        .lean()
        .exec();
      if (otherCovers.some((row) => Number(row.slot) === slot)) {
        throw new BadRequestException(`البديل مكلّف بحصة احتياط أخرى في الخانة الجديدة؛ أعد تكليف: ${label}`);
      }

      const otherLectureIds = otherCovers.map((row) => row.lectureId).filter(Boolean);
      if (otherLectureIds.length) {
        const scheduledConflict = await this.lectureModel
          .exists({ _id: { $in: otherLectureIds }, slot })
          .exec();
        if (scheduledConflict) {
          throw new BadRequestException(`البديل مكلّف بحصة احتياط أخرى في الخانة الجديدة؛ أعد تكليف: ${label}`);
        }
      }
    }
  }

  private async assertNoLectureAtDestination(
    id: string,
    classId: string,
    teacherId: string,
    dayOfWeek: string,
    slot: number,
    termId: string,
  ) {
    const excluded = { _id: { $ne: new mongoose.Types.ObjectId(id) } };
    const classConflict = await this.lectureModel
      .findOne({
        ...excluded,
        classId: new mongoose.Types.ObjectId(classId),
        dayOfWeek,
        slot,
        termId: new mongoose.Types.ObjectId(termId),
      })
      .select('_id')
      .lean()
      .exec();
    if (classConflict) {
      throw new ConflictException(`Class already has a lecture scheduled on ${dayOfWeek} at slot ${slot} in this term`);
    }
    if (teacherId) {
      const teacherConflict = await this.lectureModel
        .findOne({
          ...excluded,
          teacherId: new mongoose.Types.ObjectId(teacherId),
          dayOfWeek,
          slot,
          termId: new mongoose.Types.ObjectId(termId),
        })
        .select('_id')
        .lean()
        .exec();
      if (teacherConflict) {
        throw new ConflictException(`Teacher is already teaching another class on ${dayOfWeek} at slot ${slot} in this term`);
      }
    }
  }

  async update(id: string, updateDto: UpdateLectureDto) {
    const current: any = await this.lectureModel.findById(id).exec();
    if (!current) throw new NotFoundException(`Lecture with ID ${id} not found`);

    const currentClassId = String(current.classId);
    const currentTeacherId = String(current.teacherId ?? '');
    const currentTermId = String(current.termId);
    const next = {
      classId: String(updateDto.classId ?? currentClassId),
      teacherId: updateDto.teacherId === undefined ? currentTeacherId : String(updateDto.teacherId ?? ''),
      termId: String(updateDto.termId ?? currentTermId),
      dayOfWeek: String(updateDto.dayOfWeek ?? current.dayOfWeek),
      slot: Number(updateDto.slot ?? current.slot),
    };
    const changed = {
      classId: next.classId !== currentClassId,
      teacherId: next.teacherId !== currentTeacherId,
      termId: next.termId !== currentTermId,
      dayOfWeek: next.dayOfWeek !== current.dayOfWeek,
      slot: next.slot !== Number(current.slot),
    };
    const scheduleChanged = Object.values(changed).some(Boolean);
    const covers = scheduleChanged ? await this.futureCovers(id) : [];

    // A dated cover remains meaningful for a slot change on the same weekly
    // lesson. Moving its class, weekday, term, or teacher changes what was
    // assigned, so the owner must reassign it before editing those fields.
    if (
      covers.length &&
      (changed.classId || changed.teacherId || changed.termId || changed.dayOfWeek)
    ) {
      this.refuseCoveredScheduleChange(covers);
    }

    if (scheduleChanged) {
      await this.assertNoLectureAtDestination(id, next.classId, next.teacherId, next.dayOfWeek, next.slot, next.termId);
    }
    if (changed.slot && covers.length) {
      await this.assertNoCoverAtDestination(id, next.teacherId, next.dayOfWeek, next.slot, next.termId, covers);
    }

    const changedCovers: any[] = [];
    try {
      if (changed.slot && this.substitutionModel) {
        for (const cover of covers) {
          const result = await this.substitutionModel.updateOne(
            { _id: cover._id, substituteTeacherId: cover.substituteTeacherId },
            { $set: { slot: next.slot } },
          ).exec();
          if (result.matchedCount !== 1) {
            throw new BadRequestException(`تعذر تحديث التغطية؛ أعد تكليفها قبل نقل الحصة: ${this.describeCovers([cover])}`);
          }
          changedCovers.push(cover);
        }
      }

      const updated = await this.lectureModel
        .findByIdAndUpdate(id, updateDto, { new: true, runValidators: true })
        .populate('classId', 'name roomNumber gender')
        .populate({
          path: 'subjectOfferingId',
          populate: [
            { path: 'subjectId', select: 'subjectName subjectCode isActivity assessmentType' },
            { path: 'gradeLevelId', select: 'name order' },
          ],
        })
        .populate('teacherId', 'name email phoneNumber')
        .exec();

      if (!updated) throw new NotFoundException(`Lecture with ID ${id} not found`);
      return updated;
    } catch (error: any) {
      if (this.substitutionModel && changedCovers.length) {
        for (const cover of changedCovers) {
          const restore = cover.slot === undefined ? { $unset: { slot: 1 } } : { $set: { slot: cover.slot } };
          await this.substitutionModel.updateOne(
            { _id: cover._id, substituteTeacherId: cover.substituteTeacherId },
            restore,
          ).exec();
        }
      }
      if (error?.code === 11000 && changedCovers.length) {
        throw new BadRequestException(`البديل مشغول في الخانة الجديدة؛ أعد تكليف التغطية: ${this.describeCovers(changedCovers)}`);
      }
      throw error;
    }
  }

  async remove(id: string) {
    const covers = await this.futureCovers(id);
    if (covers.length) {
      throw new BadRequestException(
        `لا يمكن حذف الحصة ولها تكليف احتياطي قادم. أعد تكليف التغطية أولاً: ${this.describeCovers(covers)}`,
      );
    }
    const deleted = await this.lectureModel.findByIdAndDelete(id).exec();
    if (!deleted) {
      throw new NotFoundException(`Lecture with ID ${id} not found`);
    }
    return deleted;
  }

  /**
   * Wizard Step 7 — Copy Schedule Engine
   * Implements §3 of the spec and Decision #6 from user feedback.
   * Returns 4 distinct buckets: created, unresolved, needsTeacher, teacherConflict.
   */
  async copySchedule(targetAcademicYearId: string, targetTermId: string, sourceTermId: string) {
    const sourceLectures = await this.lectureModel
      .find({ termId: new mongoose.Types.ObjectId(sourceTermId) })
      .populate({
        path: 'classId',
        select: 'name gradeLevelId roomNumber',
      })
      .populate({
        path: 'subjectOfferingId',
        populate: [
          { path: 'subjectId', select: 'subjectName isActivity' },
          { path: 'gradeLevelId', select: 'name' },
        ],
      })
      .exec();

    if (sourceLectures.length === 0) {
      throw new NotFoundException('No lectures found in the source term to copy');
    }

    // Hard-block per §3.6: check if target term has subject offerings
    const targetOfferings = await this.subjectOfferingModel
      .find({ termId: new mongoose.Types.ObjectId(targetTermId) })
      .exec();

    if (targetOfferings.length === 0) {
      throw new BadRequestException(
        'Set up subjects for this term first before copying the schedule (No SubjectOfferings found in target term)',
      );
    }

    // Fetch target classes in target year
    const targetClasses = await this.classModel
      .find({ academicYearId: new mongoose.Types.ObjectId(targetAcademicYearId) })
      .exec();

    // Index target classes by "gradeLevelId_className"
    const targetClassMap = new Map<string, any>();
    for (const tc of targetClasses) {
      const key = `${tc.gradeLevelId.toString()}_${tc.name}`;
      targetClassMap.set(key, tc);
    }

    // Index target offerings by "gradeLevelId_subjectId"
    const targetOfferingMap = new Map<string, any>();
    for (const to of targetOfferings) {
      const key = `${to.gradeLevelId.toString()}_${to.subjectId.toString()}`;
      targetOfferingMap.set(key, to);
    }

    // Fetch target teacher assignments
    const targetOfferingIds = targetOfferings.map((to) => to._id);
    const targetAssignments = await this.teacherAssignmentModel
      .find({ subjectOfferingId: { $in: targetOfferingIds } })
      .exec();

    // Index target teacher assignments by "subjectOfferingId_teacherId"
    const targetAssignmentSet = new Set<string>();
    for (const ta of targetAssignments) {
      targetAssignmentSet.add(`${ta.subjectOfferingId.toString()}_${ta.teacherId.toString()}`);
    }

    // Existing lectures in target term for conflict checking
    const existingTargetLectures = await this.lectureModel
      .find({ termId: new mongoose.Types.ObjectId(targetTermId) })
      .exec();

    const bookedClassSlots = new Set<string>(); // "classId_day_slot"
    const bookedTeacherSlots = new Set<string>(); // "teacherId_day_slot"

    for (const el of existingTargetLectures) {
      bookedClassSlots.add(`${el.classId.toString()}_${el.dayOfWeek}_${el.slot}`);
      if (el.teacherId) {
        bookedTeacherSlots.add(`${el.teacherId.toString()}_${el.dayOfWeek}_${el.slot}`);
      }
    }

    const created = [];
    const unresolved = [];
    const needsTeacher = [];
    const teacherConflict = [];

    for (const sourceLec of sourceLectures) {
      const srcClass = sourceLec.classId as any;
      const srcOffering = sourceLec.subjectOfferingId as any;

      if (!srcClass || !srcOffering) {
        unresolved.push({
          sourceLectureId: sourceLec._id,
          reason: 'Source class or offering missing',
        });
        continue;
      }

      // Step a & b: Resolve target Class via (gradeLevelId + class name)
      const classKey = `${srcClass.gradeLevelId.toString()}_${srcClass.name}`;
      const targetClass = targetClassMap.get(classKey);

      if (!targetClass) {
        unresolved.push({
          sourceLectureId: sourceLec._id,
          title: `Class ${srcClass.name} — ${srcOffering.subjectId?.subjectName || 'Subject'} (${sourceLec.dayOfWeek} Slot ${sourceLec.slot})`,
          reason: `no matching class — لا يوجد فصل جديد باسم "${srcClass.name}" لهذا الصف الدراسي`,
        });
        continue;
      }

      // Step c: Resolve target SubjectOffering via (gradeLevelId + subjectId)
      const offeringKey = `${targetClass.gradeLevelId.toString()}_${srcOffering.subjectId?._id?.toString() || srcOffering.subjectId?.toString()}`;
      const targetOffering = targetOfferingMap.get(offeringKey);

      if (!targetOffering) {
        unresolved.push({
          sourceLectureId: sourceLec._id,
          title: `Class ${targetClass.name} — ${srcOffering.subjectId?.subjectName || 'Subject'} (${sourceLec.dayOfWeek} Slot ${sourceLec.slot})`,
          reason: 'no matching subject offering — لم يتم إعداد عرض المادة لهذا الترم بعد',
        });
        continue;
      }

      // Check slot conflict in target class
      const classSlotKey = `${targetClass._id.toString()}_${sourceLec.dayOfWeek}_${sourceLec.slot}`;
      if (bookedClassSlots.has(classSlotKey)) {
        unresolved.push({
          sourceLectureId: sourceLec._id,
          title: `Class ${targetClass.name} — ${srcOffering.subjectId?.subjectName || 'Subject'} (${sourceLec.dayOfWeek} Slot ${sourceLec.slot})`,
          reason: 'slot conflict — يوجد حصة مسجلة بالفعل في هذا الفصل والوقت',
        });
        continue;
      }

      // Step d: Resolve TeacherAssignment for target offering
      let assignedTeacherId: mongoose.Types.ObjectId | null = null;
      let teacherFlag: 'ok' | 'needsTeacher' | 'teacherConflict' = 'ok';

      if (sourceLec.teacherId) {
        const srcTeacherIdStr = sourceLec.teacherId.toString();
        const assignmentKey = `${targetOffering._id.toString()}_${srcTeacherIdStr}`;

        if (targetAssignmentSet.has(assignmentKey)) {
          // Teacher has assignment in target year. Now check teacher double-booking in target term
          const teacherSlotKey = `${srcTeacherIdStr}_${sourceLec.dayOfWeek}_${sourceLec.slot}`;

          if (bookedTeacherSlots.has(teacherSlotKey)) {
            // Decision #6: Teacher collision -> leave teacher null, add to teacherConflict bucket
            assignedTeacherId = null;
            teacherFlag = 'teacherConflict';
          } else {
            assignedTeacherId = sourceLec.teacherId as any;
          }
        } else {
          // Teacher has no active assignment for this offering in target year
          assignedTeacherId = null;
          teacherFlag = 'needsTeacher';
        }
      } else {
        teacherFlag = 'needsTeacher';
      }

      // Create new lecture doc
      const newLecDoc = new this.lectureModel({
        classId: targetClass._id,
        subjectOfferingId: targetOffering._id,
        termId: new mongoose.Types.ObjectId(targetTermId),
        teacherId: assignedTeacherId,
        dayOfWeek: sourceLec.dayOfWeek,
        slot: sourceLec.slot,
      });

      await newLecDoc.save();

      // Track booked slots
      bookedClassSlots.add(classSlotKey);
      if (assignedTeacherId) {
        bookedTeacherSlots.add(`${assignedTeacherId.toString()}_${sourceLec.dayOfWeek}_${sourceLec.slot}`);
      }

      const itemSummary = {
        lectureId: newLecDoc._id,
        title: `Class ${targetClass.name} — ${srcOffering.subjectId?.subjectName || 'Subject'} (${sourceLec.dayOfWeek} Slot ${sourceLec.slot})`,
      };

      if (teacherFlag === 'ok') {
        created.push(itemSummary);
      } else if (teacherFlag === 'needsTeacher') {
        needsTeacher.push({
          ...itemSummary,
          reason: 'المعلم الحالي لا يملك تكليف تدريس فعّال لهذه المادة في السنة الجديدة',
        });
      } else if (teacherFlag === 'teacherConflict') {
        teacherConflict.push({
          ...itemSummary,
          reason: 'تعارض في جدول المعلم — المعلم معين لحصة أخرى في نفس الوقت في فصل آخر',
        });
      }
    }

    return {
      message: 'Copy schedule completed',
      createdCount: created.length,
      unresolvedCount: unresolved.length,
      needsTeacherCount: needsTeacher.length,
      teacherConflictCount: teacherConflict.length,
      created,
      unresolved,
      needsTeacher,
      teacherConflict,
    };
  }
}
