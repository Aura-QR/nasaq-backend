import {
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import * as mongoose from 'mongoose';
import { EARLY_LEAVE_ONLY } from './schemas/leave-request.schema';
import { workingDatesBetween } from '../attendance/attendance.utils';
import { dayKeyOrNull } from '../common/utils/calendar-day.util';
import {
  schoolNow,
  worksOn,
} from '../teacher-attendance/teacher-presence.util';
import { syncEarlyLeaveFlags } from '../teacher-attendance/early-leave-approval.util';
import {
  CreateLeaveRequestDto,
  ReviewLeaveRequestDto,
} from './dto/leave-request.dto';
import { adminsWhoCanRead } from '../notifications/admin-audience';
import { DutyCommon, DutyDeps, dayStart } from './duty-common';

/** At most this many calendar days in one planned absence. */
const MAX_PLANNED_DAYS = 30;

/** Every part still logs under the service's own name. */
const LOG_CONTEXT = 'DutyService';

/** Leave requests: asking, planned absences, review, cancelling, and who is told. */
export class DutyLeaveService {
  constructor(
    private readonly deps: () => DutyDeps,
    private readonly common: DutyCommon,
  ) {}

  private get leaveModel() {
    return this.deps().leaveModel;
  }

  private get substitutionModel() {
    return this.deps().substitutionModel;
  }

  private get teacherModel() {
    return this.deps().teacherModel;
  }

  private get attendanceModel() {
    return this.deps().attendanceModel;
  }

  private get adminModel() {
    return this.deps().adminModel;
  }

  private get notifications() {
    return this.deps().notifications;
  }

  private get permissions() {
    return this.deps().permissions;
  }

  // ───────────────────────────────────────────────── leave requests
  async createLeaveRequest(dto: CreateLeaveRequestDto, user: any) {
    // A teacher always files for themselves; only staff may file on behalf.
    const teacherId =
      user?.role === 'TEACHER' ? String(user.userId) : (dto.teacherId ?? null);

    if (!teacherId) {
      throw new BadRequestException('teacherId مطلوب عند تقديم الطلب نيابة عن معلم');
    }

    const teacher = await this.teacherModel.findById(teacherId).lean().exec();
    if (!teacher) {
      throw new NotFoundException(`المدرس ${teacherId} غير موجود`);
    }

    if (dto.kind === 'full_day') {
      return this.createPlannedAbsence(dto, teacher, user);
    }
    if (!dto.leaveAt) {
      throw new BadRequestException('leaveAt مطلوب في الاستئذان');
    }

    const date = dayStart(dto.date);

    const existing = await this.leaveModel.findOne({ teacherId, date }).exec();
    if (existing) {
      if (existing.status !== 'pending') {
        throw new BadRequestException(
          `تمت مراجعة استئذان هذا اليوم بالفعل (${existing.status}).`,
        );
      }
      // A second request for the same day is an edit of the first, not a
      // separate ask — the day has one answer.
      existing.kind = 'early_leave';
      existing.groupId = null;
      existing.leaveAt = dto.leaveAt;
      existing.fromSlot = dto.fromSlot ?? null;
      existing.reason = dto.reason ?? '';
      await existing.save();
      await this.announceLeaveRequest(existing, user, true);
      return { message: 'تم تحديث طلب الاستئذان', data: existing };
    }

    const created = await new this.leaveModel({
      teacherId,
      teacherName: (teacher as any).name ?? '',
      date,
      leaveAt: dto.leaveAt,
      fromSlot: dto.fromSlot ?? null,
      reason: dto.reason ?? '',
      status: 'pending',
    }).save();

    await this.announceLeaveRequest(created, user, false);
    return { message: 'تم إرسال طلب الاستئذان', data: created };
  }

  private static rangeLabel(dates: Date[]): string {
    const labels = dates.map((d) => dayKeyOrNull(d) as string).sort();
    return labels.length > 1 ? `${labels[0]} إلى ${labels[labels.length - 1]}` : labels[0] ?? '';
  }

  /**
   * «غياب مسبق»: a whole day, or several, known ahead — one row per working
   * day she works, sharing a groupId. A teacher's request waits for review;
   * staff filing on her behalf are the approvers, so theirs is approved.
   * Nothing is written unless every day passes.
   */
  private async createPlannedAbsence(dto: CreateLeaveRequestDto, teacher: any, user: any) {
    const settings = await this.common.schoolSettings(user?.schoolId ?? teacher.schoolId);
    const today = schoolNow(settings?.timezone).date;
    const from = dayStart(dto.date);
    const to = dayStart(dto.dateTo ?? dto.date);

    if (from < today) {
      throw new BadRequestException('لا يُسجَّل غياب مسبق ليوم مضى؛ للأيام الماضية عذر الغياب');
    }
    if (to < from) {
      throw new BadRequestException('تاريخ النهاية يجب ألا يسبق تاريخ البداية');
    }
    const span = Math.round((to.getTime() - from.getTime()) / 86400000) + 1;
    if (span > MAX_PLANNED_DAYS) {
      throw new BadRequestException(`الغياب المسبق لا يتجاوز ${MAX_PLANNED_DAYS} يومًا`);
    }

    // Weekends, holidays and her own days off are not absences.
    const days = workingDatesBetween(settings, from, to).filter((d) => worksOn(teacher.workDays, d));
    if (days.length === 0) {
      throw new BadRequestException('لا توجد أيام دوام في الفترة المحددة');
    }

    const existing: any[] = await this.leaveModel
      .find({ teacherId: teacher._id, date: { $in: days } })
      .exec();
    const reviewed = existing.find((r) => r.status !== 'pending');
    if (reviewed) {
      throw new BadRequestException(`يوجد طلب مراجَع بتاريخ ${dayKeyOrNull(reviewed.date)}`);
    }

    const byStaff = user?.role !== 'TEACHER';
    const groupId = new mongoose.Types.ObjectId();
    const review = byStaff
      ? {
          status: 'approved',
          reviewedBy: user?.userId ?? null,
          reviewedByName: user?.name ?? user?.email ?? '',
          reviewedAt: new Date(),
        }
      : { status: 'pending' };
    const fields = {
      kind: 'full_day',
      groupId,
      leaveAt: null,
      fromSlot: null,
      reason: dto.reason ?? '',
      ...review,
    };

    // A pending request on one of these days becomes this one.
    const taken = new Set(existing.map((r) => dayKeyOrNull(r.date)));
    if (existing.length) {
      await this.leaveModel.updateMany({ _id: { $in: existing.map((r) => r._id) } }, { $set: fields }).exec();
    }
    const fresh = days.filter((d) => !taken.has(dayKeyOrNull(d)));
    if (fresh.length) {
      await this.leaveModel.insertMany(
        fresh.map((date) => ({ teacherId: teacher._id, teacherName: teacher.name ?? '', date, ...fields })),
      );
    }

    const rows: any[] = await this.leaveModel.find({ groupId }).sort({ date: 1 }).lean().exec();
    const label = DutyLeaveService.rangeLabel(days);
    if (byStaff) await this.syncEarlyLeave(teacher._id, days);

    try {
      if (byStaff) {
        await this.notifications.notify({
          recipientId: teacher._id,
          type: 'leave_approved',
          title: 'تم تسجيل غيابك المسبق',
          body: [label, dto.reason].filter(Boolean).join(' · '),
          data: {
            leaveRequestId: String(rows[0]?._id),
            groupId: String(groupId),
            kind: 'full_day',
            dates: rows.map((r) => dayKeyOrNull(r.date)),
            status: 'approved',
          },
        });
      } else {
        await this.announcePlannedAbsence(rows, teacher, user, label);
      }
    } catch (error: any) {
      new Logger(LOG_CONTEXT).error(`Could not announce planned absence ${groupId}: ${error?.message}`);
    }

    return {
      message: byStaff ? 'تم تسجيل الغياب المسبق' : 'تم إرسال طلب الغياب',
      data: rows.map((r) => ({ ...r, date: dayKeyOrNull(r.date), groupDays: rows.length })),
      groupId: String(groupId),
    };
  }

  /** One notice to the admins for the whole group. */
  private async announcePlannedAbsence(rows: any[], teacher: any, user: any, label: string) {
    const schoolId = user?.schoolId ?? rows[0]?.schoolId;
    if (!schoolId) return;
    const admins = await this.adminModel
      .find({ schoolId: new mongoose.Types.ObjectId(String(schoolId)), role: { $in: ['OWNER', 'MANAGER', 'SUPERVISOR'] } })
      .select('_id role jobTitleId')
      .setOptions({ skipTenantScope: true })
      .lean()
      .exec();
    const recipients = await adminsWhoCanRead(admins as any[], 'duty', schoolId, this.permissions);
    await Promise.all(
      recipients.map((recipientId) =>
        this.notifications.notify({
          recipientId,
          type: 'leave_requested',
          title: 'طلب غياب يوم كامل',
          body: [`${teacher.name ?? 'معلم'} · ${label}`, rows[0]?.reason].filter(Boolean).join(' — '),
          data: {
            leaveRequestId: String(rows[0]._id),
            groupId: String(rows[0].groupId),
            kind: 'full_day',
            teacherId: String(teacher._id),
            teacherName: teacher.name ?? '',
            dates: rows.map((r) => dayKeyOrNull(r.date)),
          },
        }),
      ),
    );
  }

  /**
   * Covers already assigned for these days of this teacher. Never deleted
   * here: the screen asks the manager, and cancelling sends cover_removed.
   */
  private async affectedCovers(teacherId: any, dates: Date[]) {
    if (!dates.length) return [];
    const rows: any[] = await this.substitutionModel
      .find({ absentTeacherId: teacherId, date: { $in: dates } })
      .populate({ path: 'lectureId', select: 'slot' })
      .lean()
      .exec();
    return rows
      .map((r) => ({
        substitutionId: String(r._id),
        date: dayKeyOrNull(r.date),
        slot: r.lectureId?.slot ?? null,
        substituteTeacherName: r.substituteTeacherName ?? '',
      }))
      .sort((a, b) => String(a.date).localeCompare(String(b.date)) || (a.slot ?? 0) - (b.slot ?? 0));
  }

  /**
   * Tells the school's administrators a teacher asked to leave early.
   *
   * There was no notice at all: the request sat in the duty screen until
   * somebody happened to open it, and a teacher asking to leave at ten got
   * her answer after ten, if at all. Staff leave already notified; teachers
   * now match it. Whoever filed it on the teacher's behalf is not told.
   * Never throws: the request is saved whether or not the notice goes out.
   */
  private async announceLeaveRequest(request: any, user: any, updated: boolean) {
    try {
      const schoolId = user?.schoolId ?? request.schoolId;
      if (!schoolId) return;
      const admins = await this.adminModel
        .find({
          schoolId: new mongoose.Types.ObjectId(String(schoolId)),
          role: { $in: ['OWNER', 'MANAGER', 'SUPERVISOR'] },
        })
        .select('_id role jobTitleId')
        .setOptions({ skipTenantScope: true })
        .lean()
        .exec();
      const actor = user?.role === 'TEACHER' ? null : String(user?.userId ?? '');
      const recipients = (await adminsWhoCanRead(admins as any[], 'duty', schoolId, this.permissions)).filter(
        (id) => id !== actor,
      );
      const dateLabel = dayKeyOrNull(request.date);
      await Promise.all(
        recipients.map((recipientId) =>
          this.notifications.notify({
            recipientId,
            type: 'leave_requested',
            title: `${updated ? 'تعديل طلب استئذان' : 'طلب استئذان'} — ${request.teacherName || 'معلم'}`,
            body: [`${dateLabel} · انصراف ${request.leaveAt}`, request.reason].filter(Boolean).join(' — '),
            data: {
              leaveRequestId: String(request._id),
              teacherId: String(request.teacherId),
              teacherName: request.teacherName ?? '',
              date: dateLabel,
              leaveAt: request.leaveAt,
            },
          }),
        ),
      );
    } catch (error: any) {
      new Logger(LOG_CONTEXT).error(`Could not announce leave request ${request?._id}: ${error?.message}`);
    }
  }

  async listLeaveRequests(filters: {
    date?: string;
    from?: string;
    to?: string;
    status?: string;
    teacherId?: string;
    kind?: string;
  }, user: any) {
    const query: any = {};

    if (filters.date) {
      query.date = dayStart(filters.date);
    } else if (filters.from || filters.to) {
      query.date = {};
      if (filters.from) query.date.$gte = dayStart(filters.from);
      if (filters.to) query.date.$lte = dayStart(filters.to);
    }

    if (filters.status) query.status = filters.status;
    if (filters.kind === 'full_day') query.kind = 'full_day';
    else if (filters.kind === 'early_leave') Object.assign(query, EARLY_LEAVE_ONLY);
    else if (filters.kind) throw new BadRequestException('kind لازم يكون early_leave أو full_day');

    // A teacher only ever sees their own, whatever they ask for.
    if (user?.role === 'TEACHER') {
      query.teacherId = user.userId;
    } else if (filters.teacherId) {
      query.teacherId = filters.teacherId;
    }

    const rows = await this.leaveModel
      .find(query)
      .sort({ date: -1, createdAt: -1 })
      .lean()
      .exec();

    // How many days each group has, so a client can show «3 أيام» on one row.
    const groupIds = [...new Set(rows.map((r: any) => r.groupId).filter(Boolean).map(String))];
    const sizes = new Map<string, number>(
      groupIds.length
        ? (
            await this.leaveModel
              .aggregate([
                { $match: { groupId: { $in: groupIds.map((id) => new mongoose.Types.ObjectId(id)) } } },
                { $group: { _id: '$groupId', n: { $sum: 1 } } },
              ])
              .exec()
          ).map((g: any) => [String(g._id), g.n] as [string, number])
        : [],
    );

    return rows.map((row: any) => ({
      ...row,
      date: dayKeyOrNull(row.date),
      kind: row.kind ?? 'early_leave',
      groupId: row.groupId ? String(row.groupId) : null,
      groupDays: row.groupId ? sizes.get(String(row.groupId)) ?? 1 : 1,
    }));
  }

  async reviewLeaveRequest(id: string, dto: ReviewLeaveRequestDto, user: any) {
    if (user?.role === 'TEACHER') {
      throw new ForbiddenException('المدرس لا يراجع استئذانه بنفسه');
    }

    const request = await this.leaveModel.findById(id).exec();
    if (!request) {
      throw new NotFoundException(`طلب الاستئذان ${id} غير موجود`);
    }

    // Days filed together are decided together, with one notice.
    if (request.groupId) {
      return this.reviewGroup(request, dto, user);
    }

    request.status = dto.status;
    request.reviewNote = dto.reviewNote ?? '';
    request.reviewedBy = user?.userId ?? null;
    request.reviewedByName = user?.name ?? user?.email ?? '';
    request.reviewedAt = new Date();
    await request.save();
    await this.syncEarlyLeave(request.teacherId, [request.date]);

    // Otherwise the teacher only finds out by opening a screen they have no
    // reason to open.
    if (dto.status === 'approved' || dto.status === 'rejected') {
      await this.notifications.notify({
        recipientId: request.teacherId,
        type: dto.status === 'approved' ? 'leave_approved' : 'leave_rejected',
        title:
          dto.status === 'approved'
            ? 'تمت الموافقة على استئذانك'
            : 'تم رفض طلب الاستئذان',
        body: [
          dayKeyOrNull(request.date),
          `انصراف ${request.leaveAt}`,
          request.reviewNote,
        ]
          .filter(Boolean)
          .join(' · '),
        data: {
          leaveRequestId: String(request._id),
          date: dayKeyOrNull(request.date),
          status: dto.status,
        },
      });
    }

    return {
      message:
        dto.status === 'approved'
          ? 'تمت الموافقة على الاستئذان'
          : dto.status === 'rejected'
            ? 'تم رفض الاستئذان'
            : 'تم إرجاع الطلب للمراجعة',
      data: request,
    };
  }

  private async reviewGroup(request: any, dto: ReviewLeaveRequestDto, user: any) {
    const rows: any[] = await this.leaveModel.find({ groupId: request.groupId }).sort({ date: 1 }).lean().exec();
    const wasApproved = rows.filter((r) => r.status === 'approved');
    await this.leaveModel
      .updateMany(
        { groupId: request.groupId },
        {
          $set: {
            status: dto.status,
            reviewNote: dto.reviewNote ?? '',
            reviewedBy: user?.userId ?? null,
            reviewedByName: user?.name ?? user?.email ?? '',
            reviewedAt: new Date(),
          },
        },
      )
      .exec();
    await this.syncEarlyLeave(request.teacherId, rows.map((r) => r.date));

    const label = DutyLeaveService.rangeLabel(rows.map((r) => r.date));
    if (dto.status === 'approved' || dto.status === 'rejected') {
      await this.notifications.notify({
        recipientId: request.teacherId,
        type: dto.status === 'approved' ? 'leave_approved' : 'leave_rejected',
        title: dto.status === 'approved' ? 'تمت الموافقة على غيابك' : 'تم رفض طلب الغياب',
        body: [label, dto.reviewNote].filter(Boolean).join(' · '),
        data: {
          leaveRequestId: String(request._id),
          groupId: String(request.groupId),
          kind: request.kind ?? 'early_leave',
          dates: rows.map((r) => dayKeyOrNull(r.date)),
          status: dto.status,
        },
      });
    }

    // An approved group taken back: its covers are now for a teacher who is
    // coming. Listed, not deleted — the manager decides.
    const affectedCovers =
      dto.status !== 'approved'
        ? await this.affectedCovers(request.teacherId, wasApproved.map((r) => r.date))
        : [];
    const updated: any[] = await this.leaveModel.find({ groupId: request.groupId }).sort({ date: 1 }).lean().exec();

    return {
      message:
        dto.status === 'approved'
          ? 'تمت الموافقة على الغياب'
          : dto.status === 'rejected'
            ? 'تم رفض الغياب'
            : 'تم إرجاع الطلب للمراجعة',
      data: updated.map((r) => ({ ...r, date: dayKeyOrNull(r.date), groupDays: updated.length })),
      affectedCovers,
    };
  }

  /**
   * Cancel a request. A group goes as a whole unless staff ask for one day
   * (`scope=day`). A teacher cancels only her own, and only while pending.
   * Covers set for the cancelled days are returned, not deleted.
   */
  async cancelLeaveRequest(id: string, user: any, scope: string = 'group') {
    if (scope !== 'group' && scope !== 'day') {
      throw new BadRequestException('scope لازم يكون day أو group');
    }
    const request = await this.leaveModel.findById(id).exec();
    if (!request) {
      throw new NotFoundException(`طلب الاستئذان ${id} غير موجود`);
    }

    if (user?.role === 'TEACHER') {
      if (String(request.teacherId) !== String(user.userId)) {
        throw new ForbiddenException('ليس مسموحاً لك بإلغاء استئذان مدرس تاني');
      }
      if (request.status !== 'pending') {
        throw new BadRequestException(
          'تمت مراجعة الطلب بالفعل — راجع الإدارة لتعديله.',
        );
      }
      // Her own pending group goes together.
      scope = 'group';
    }

    const rows: any[] =
      request.groupId && scope === 'group'
        ? await this.leaveModel.find({ groupId: request.groupId }).lean().exec()
        : [request.toObject()];
    if (user?.role === 'TEACHER' && rows.some((r) => r.status !== 'pending')) {
      throw new BadRequestException('تمت مراجعة الطلب بالفعل — راجع الإدارة لتعديله.');
    }

    await this.leaveModel.deleteMany({ _id: { $in: rows.map((r) => r._id) } }).exec();
    await this.syncEarlyLeave(request.teacherId, rows.map((r) => r.date));
    const affectedCovers = await this.affectedCovers(
      request.teacherId,
      rows.filter((r) => r.status === 'approved').map((r) => r.date),
    );
    return {
      message: request.kind === 'full_day' ? 'تم إلغاء الغياب المسبق' : 'تم إلغاء طلب الاستئذان',
      data: request,
      cancelled: rows.map((r) => ({ _id: String(r._id), date: dayKeyOrNull(r.date) })),
      affectedCovers,
    };
  }

  /**
   * Brings the «بإذن» flag on these days' attendance records in step with the
   * leaves, after a leave's status changed. Checking out snapshots it once;
   * an approval that came after she left would otherwise never reach it.
   * Never fails the request: the review is saved, and the reports read the
   * leaves themselves.
   */
  private async syncEarlyLeave(teacherId: any, dates: Date[]) {
    try {
      await syncEarlyLeaveFlags(this.leaveModel, this.attendanceModel, teacherId, dates);
    } catch (error: any) {
      new Logger(LOG_CONTEXT).error(`Could not sync the early-leave flag of ${teacherId}: ${error?.message}`);
    }
  }

  /**
   * Is this teacher excused from part of this day?
   *
   * Used by the attendance module so a sanctioned departure is not recorded as
   * leaving early. Returns null when there is no approved request.
   */
  async findApprovedLeave(teacherId: any, date: Date, kind: 'early_leave' | 'full_day' = 'early_leave') {
    return this.leaveModel
      .findOne({
        teacherId,
        date: dayStart(date),
        status: 'approved',
        ...(kind === 'full_day' ? { kind: 'full_day' } : EARLY_LEAVE_ONLY),
      })
      .lean()
      .exec();
  }
}
