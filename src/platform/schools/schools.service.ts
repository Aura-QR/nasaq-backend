import { assertGradingSystemMayChange, gradingSystemOf } from '../../grade-register/grading-system.util';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel, InjectConnection } from '@nestjs/mongoose';
import { Model, Connection, Types } from 'mongoose';
import * as mongoose from 'mongoose';
import { School } from './schemas/school.schema';
import { Admin } from 'src/admin/schemas/admin.schema';
import { Permission } from 'src/permissions/schemas/permission.schema';
import { PlatformAdmin } from '../platform-admins/schemas/platform-admin.schema';
import { WEEKDAYS } from './schemas/school.schema';
import {
  MANAGER_PERMISSIONS,
  STUDENT_PERMISSIONS,
  TEACHER_PERMISSIONS,
} from 'src/permissions/default-permissions';
import { RegisterSchoolDto } from './dto/register-school.dto';
import { UpdateSchoolDto } from './dto/update-school.dto';
import {
  ActivateSchoolDto,
  ApproveSchoolDto,
  ListSchoolsQueryDto,
  OwnerPasswordDto,
  RejectSchoolDto,
  RenewSchoolDto,
  SchoolNotesDto,
  SubscriptionTermDto,
  SuspendSchoolDto,
} from './dto/school-subscription.dto';
import { PasswordUtil } from 'src/auth/utils/password.util';
import { TenantContextService } from 'src/tenancy/tenant-context.service';
import { EmailService } from 'src/email/email.service';
import { todayAtSchool } from 'src/common/utils/school-date.util';
import { validateObjectId } from 'src/common/utils/object-id.util';
import {
  LIVE_STATUSES,
  STATUS_LABELS,
  SubscriptionStatus,
  daysLeft,
  dueForExpiryFilter,
  endOfSchoolDay,
  expireSchool,
  expiringFilter,
  isDateKey,
  startOfSchoolDay,
  statusPatch,
} from './school-subscription.util';

import { Inject, Optional, forwardRef } from '@nestjs/common';
import { FinancialRecordService } from 'src/financial/financial-record.service';

/** What the sign-up form shows once the request is in. */
export const REGISTERED_MESSAGE = 'تم استلام طلب اشتراككم، وسيتواصل معكم فريق نسق خلال يوم عمل.';

/** The list never carries settings, history, notes or anything secret. */
const LIST_PROJECTION = {
  name: 1,
  slug: 1,
  email: 1,
  phone: 1,
  city: 1,
  contactName: 1,
  expectedStudents: 1,
  requestMessage: 1,
  subscriptionStatus: 1,
  subscriptionPlan: 1,
  isActive: 1,
  subscriptionStartedAt: 1,
  subscriptionEndsAt: 1,
  createdAt: 1,
  ownerId: 1,
} as const;

/** The tabs on the platform page, in the order counts lists them. */
const COUNTED_STATUSES = ['pending', 'trialing', 'active', 'expired', 'suspended', 'rejected'] as const;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\\-\/]/g, '\\$&');
}

@Injectable()
export class SchoolsService implements OnModuleInit {
  private readonly logger = new Logger(SchoolsService.name);

  constructor(
    @InjectModel(School.name) private schoolModel: Model<School>,
    @InjectModel(Admin.name) private adminModel: Model<Admin>,
    @InjectModel(Permission.name) private permissionModel: Model<Permission>,
    @InjectConnection() private readonly connection: Connection,
    private readonly tenantContext: TenantContextService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() @Inject(forwardRef(() => FinancialRecordService)) private readonly financialRecordService?: FinancialRecordService,
  ) {}

  onModuleInit() {
    if (!process.env.PLATFORM_NOTIFY_EMAIL) {
      this.logger.warn(
        'PLATFORM_NOTIFY_EMAIL is not set — new school sign-up requests will not be emailed to the platform team.',
      );
    }
  }

  // ── Sign-up ────────────────────────────────────────────────────────────

  /**
   * A school asks to join. It is created switched off, as a pending request:
   * nobody can sign in to it until a super admin approves it with an end date.
   * No token is issued — there is nothing yet to sign in to.
   */
  async register(dto: RegisterSchoolDto) {
    const slug = dto.slug.toLowerCase().trim();

    // Check slug uniqueness globally
    const existingSchool = await this.schoolModel
      .findOne({ slug })
      .setOptions({ skipTenantScope: true });
    if (existingSchool) {
      throw new ConflictException('الرابط التعريفي للمدرسة مستخدم بالفعل');
    }

    // Check admin email/username uniqueness globally
    const existingAdmin = await this.adminModel
      .findOne({
        $or: [{ email: dto.ownerEmail }, { username: dto.ownerUsername }],
      })
      .setOptions({ skipTenantScope: true });
    if (existingAdmin) {
      throw new ConflictException('البريد الإلكتروني أو اسم المستخدم لمدير المدرسة مستخدم بالفعل');
    }

    const now = new Date();
    const ownerName = String(dto.ownerName ?? '').trim();

    // Step 1: Create the school (no tenantScopedPlugin — safe to run outside context)
    const school = await new this.schoolModel({
      name: dto.schoolName,
      slug,
      email: dto.schoolEmail,
      phone: dto.phone,
      city: dto.city,
      contactName: ownerName,
      expectedStudents: dto.expectedStudents ?? null,
      requestMessage: dto.message,
      ...statusPatch('pending'),
      subscriptionHistory: [{ action: 'registered', at: now, by: null, status: 'pending' }],
    }).save();

    const schoolId = school._id.toString();

    try {
      // Steps 2-5: Run inside a tenant context so tenantScopedPlugin is satisfied
      await this.tenantContext.runWithTenant(
        schoolId,
        false,
        async () => {
          // 2. Hash owner password
          const hashedPassword = await PasswordUtil.hash(dto.ownerPassword);

          // 3. Create the Owner Admin document (tenantScopedPlugin will auto-stamp schoolId)
          const owner = await new this.adminModel({
            username: dto.ownerUsername,
            email: dto.ownerEmail,
            password: hashedPassword,
            fullName: ownerName,
            role: 'OWNER',
            schoolId: school._id,
          }).save();

          // 4. Link Owner to the School
          school.ownerId = owner._id as any;
          await school.save();

          // 5. Seed default permissions for the school.
          //
          // These tables live in src/permissions/default-permissions.ts and MUST NOT be
          // inlined here again. They used to be, and because this path is what every real
          // school is seeded from, the copy in PermissionsService was only ever a fallback
          // — editing it changed nothing for anybody, with no error to show for it.
          await this.permissionModel.create([
            { role: 'MANAGER', schoolId: school._id, permissions: MANAGER_PERMISSIONS },
            { role: 'TEACHER', schoolId: school._id, permissions: TEACHER_PERMISSIONS },
            { role: 'STUDENT', schoolId: school._id, permissions: STUDENT_PERMISSIONS },
          ]);
        },
      );
    } catch (error) {
      // Rollback orphaned school & owner admin if secondary steps fail
      await this.adminModel.deleteMany({ schoolId: school._id }).setOptions({ skipTenantScope: true });
      await this.schoolModel.findByIdAndDelete(school._id).setOptions({ skipTenantScope: true });
      throw error;
    }

    // Not awaited: a slow or broken mail server must not hold up, or fail,
    // the school's sign-up. notifyNewRequest catches and logs its own errors.
    void this.notifyNewRequest(school);

    return {
      status: 'pending',
      school: { id: schoolId, name: school.name },
      message: REGISTERED_MESSAGE,
    };
  }

  /** Email the platform team about a new request. Never throws. */
  private async notifyNewRequest(school: School): Promise<void> {
    const to = process.env.PLATFORM_NOTIFY_EMAIL;
    if (!to || !this.emailService) return;
    try {
      await this.emailService.sendNewSchoolRequest(to, {
        id: school._id.toString(),
        name: school.name,
        contactName: school.contactName,
        phone: school.phone,
        email: school.email,
        city: school.city,
        expectedStudents: school.expectedStudents,
        requestMessage: school.requestMessage,
      });
    } catch (error) {
      this.logger.error(
        `New school request email failed for school ${school._id}: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  // ── Platform list ──────────────────────────────────────────────────────

  async list(query: ListSchoolsQueryDto = {}) {
    const now = new Date();
    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit) || 25)));

    const and: Record<string, any>[] = [];

    if (query.status === 'expiring') {
      and.push(expiringFilter(now));
    } else if (query.status) {
      and.push({ subscriptionStatus: query.status });
    }

    const search = query.search?.trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      const owners = await this.adminModel
        .find({ role: 'OWNER', $or: [{ username: rx }, { email: rx }] }, { schoolId: 1 })
        .setOptions({ skipTenantScope: true })
        .lean();
      const ownerSchoolIds = owners.map((o: any) => o.schoolId).filter(Boolean);
      and.push({
        $or: [
          { name: rx },
          { slug: rx },
          { email: rx },
          { phone: rx },
          { contactName: rx },
          { city: rx },
          ...(ownerSchoolIds.length ? [{ _id: { $in: ownerSchoolIds } }] : []),
        ],
      });
    }

    if (query.city) and.push({ city: query.city });

    const createdAt = this.dayRange(query.createdFrom, query.createdTo);
    if (createdAt) and.push({ createdAt });
    const endsAt = this.dayRange(query.endsFrom, query.endsTo);
    if (endsAt) and.push({ subscriptionEndsAt: endsAt });

    const match = and.length ? { $and: and } : {};

    // No end date sorts last when sorting by end date: "ends soonest" first.
    const byEnd = query.sort === 'subscriptionEndsAt';
    const sort: Record<string, 1 | -1> =
      query.sort === 'name'
        ? { name: 1, _id: 1 }
        : byEnd
          ? { _noEnd: 1, subscriptionEndsAt: 1, _id: 1 }
          : { createdAt: -1, _id: -1 };

    const [rows, total, counts, cities] = await Promise.all([
      this.schoolModel.aggregate([
        { $match: match },
        ...(byEnd
          ? [{ $addFields: { _noEnd: { $cond: [{ $ifNull: ['$subscriptionEndsAt', false] }, 0, 1] } } }]
          : []),
        { $sort: sort },
        { $skip: (page - 1) * limit },
        { $limit: limit },
        { $project: LIST_PROJECTION },
      ]),
      this.schoolModel.countDocuments(match).setOptions({ skipTenantScope: true }),
      this.statusCounts(now),
      this.schoolModel.distinct('city', { city: { $nin: [null, ''] } }).setOptions({ skipTenantScope: true }),
    ]);

    const ids = rows.map((r: any) => r._id);
    const db = this.connection.db;
    const countBySchool = (collection: string) =>
      ids.length
        ? db
            .collection(collection)
            .aggregate([{ $match: { schoolId: { $in: ids } } }, { $group: { _id: '$schoolId', n: { $sum: 1 } } }])
            .toArray()
        : Promise.resolve([]);

    const [studentCounts, teacherCounts, owners] = await Promise.all([
      countBySchool('students'),
      countBySchool('teachers'),
      ids.length
        ? db
            .collection('admins')
            .find(
              { schoolId: { $in: ids }, role: 'OWNER' },
              { projection: { username: 1, email: 1, fullName: 1, schoolId: 1 } },
            )
            .toArray()
        : Promise.resolve([]),
    ]);

    const tally = (list: any[]) => new Map(list.map((r) => [String(r._id), r.n as number]));
    const students = tally(studentCounts);
    const teachers = tally(teacherCounts);

    const items = rows.map((row: any) => {
      const id = String(row._id);
      const schoolOwners = owners.filter((o: any) => String(o.schoolId) === id);
      const owner =
        schoolOwners.find((o: any) => row.ownerId && String(o._id) === String(row.ownerId)) ?? schoolOwners[0];
      // ownerId is only read to pick the owner; it is not part of the item.
      const fields = { ...row };
      delete fields.ownerId;
      return {
        ...fields,
        city: row.city ?? null,
        contactName: row.contactName ?? null,
        expectedStudents: row.expectedStudents ?? null,
        requestMessage: row.requestMessage ?? null,
        subscriptionStartedAt: row.subscriptionStartedAt ?? null,
        subscriptionEndsAt: row.subscriptionEndsAt ?? null,
        daysLeft: daysLeft(row.subscriptionEndsAt, now),
        owner: owner ? ownerSummary(owner) : null,
        stats: { students: students.get(id) ?? 0, teachers: teachers.get(id) ?? 0 },
      };
    });

    return {
      items,
      total,
      page,
      limit,
      counts,
      cities: (cities as unknown[])
        .map((c) => String(c).trim())
        .filter(Boolean)
        .filter((c, i, all) => all.indexOf(c) === i)
        .sort((a, b) => a.localeCompare(b, 'ar')),
    };
  }

  /** Tab numbers. Global: no filter of the list applies to them. */
  private async statusCounts(now: Date) {
    const [grouped, expiring, all] = await Promise.all([
      this.schoolModel.aggregate([{ $group: { _id: '$subscriptionStatus', n: { $sum: 1 } } }]),
      this.schoolModel.countDocuments(expiringFilter(now)).setOptions({ skipTenantScope: true }),
      this.schoolModel.countDocuments({}).setOptions({ skipTenantScope: true }),
    ]);
    const counts: Record<string, number> = { all };
    for (const status of COUNTED_STATUSES) counts[status] = 0;
    for (const row of grouped) {
      if ((COUNTED_STATUSES as readonly string[]).includes(row._id)) counts[row._id] = row.n;
    }
    counts.expiring = expiring;
    return {
      all: counts.all,
      pending: counts.pending,
      trialing: counts.trialing,
      active: counts.active,
      expiring: counts.expiring,
      expired: counts.expired,
      suspended: counts.suspended,
      rejected: counts.rejected,
    };
  }

  /** A Riyadh-day range for a list filter: from 00:00 of the first to the end of the last. */
  private dayRange(from?: string, to?: string) {
    if (!from && !to) return null;
    for (const day of [from, to]) {
      if (day && !isDateKey(day)) throw new BadRequestException('التاريخ غير صحيح');
    }
    return {
      ...(from ? { $gte: startOfSchoolDay(from) } : {}),
      ...(to ? { $lte: endOfSchoolDay(to) } : {}),
    };
  }

  // ── One school ─────────────────────────────────────────────────────────

  async findOne(id: string) {
    const school = await this.schoolModel.findById(id).setOptions({ skipTenantScope: true }).lean();
    if (!school) {
      throw new NotFoundException(`المدرسة بمعرف ${id} غير موجودة`);
    }

    const schoolObjectId = new mongoose.Types.ObjectId(id);
    const db = this.connection.db;

    const [
      studentCount,
      teacherCount,
      subjectCount,
      bookCount,
      classCount,
      managerCount,
      examCount,
      projectCount,
      ownerAdmin,
    ] = await Promise.all([
      db.collection('students').countDocuments({ schoolId: schoolObjectId }),
      db.collection('teachers').countDocuments({ schoolId: schoolObjectId }),
      db.collection('subjects').countDocuments({ schoolId: schoolObjectId }),
      db.collection('libraries').countDocuments({ schoolId: schoolObjectId }),
      db.collection('classes').countDocuments({ schoolId: schoolObjectId }),
      db.collection('admins').countDocuments({ schoolId: schoolObjectId, role: { $in: ['MANAGER', 'SUPERVISOR'] } }),
      db.collection('exams').countDocuments({ schoolId: schoolObjectId }),
      db.collection('projects').countDocuments({ schoolId: schoolObjectId }),
      db.collection('admins').findOne({ schoolId: schoolObjectId, role: 'OWNER' }, { projection: { password: 0 } }),
    ]);

    return {
      ...school,
      subscriptionStartedAt: (school as any).subscriptionStartedAt ?? null,
      subscriptionEndsAt: (school as any).subscriptionEndsAt ?? null,
      daysLeft: daysLeft((school as any).subscriptionEndsAt),
      adminNotes: (school as any).adminNotes ?? '',
      statusReason: (school as any).statusReason ?? '',
      subscriptionHistory: await this.historyWithNames((school as any).subscriptionHistory),
      owner: ownerAdmin ? ownerSummary(ownerAdmin) : null,
      stats: {
        students: studentCount,
        teachers: teacherCount,
        subjects: subjectCount,
        books: bookCount,
        classes: classCount,
        managers: managerCount,
        exams: examCount,
        projects: projectCount,
      },
    };
  }

  /** Newest first, each entry with the platform admin's name beside their id. */
  private async historyWithNames(history: any[] | undefined) {
    const events = Array.isArray(history) ? [...history].reverse() : [];
    const ids = [...new Set(events.map((e) => (e.by ? String(e.by) : null)).filter(Boolean))] as string[];
    const names = new Map<string, string>();
    if (ids.length) {
      const collection =
        this.connection.models[PlatformAdmin.name]?.collection.collectionName ?? 'platformadmins';
      const admins = await this.connection.db
        .collection(collection)
        .find({ _id: { $in: ids.map((i) => new Types.ObjectId(i)) } }, { projection: { name: 1 } })
        .toArray();
      for (const a of admins) names.set(String(a._id), a.name);
    }
    return events.map((e) => ({ ...e, byName: e.by ? names.get(String(e.by)) ?? null : null }));
  }

  // ── Subscription actions ───────────────────────────────────────────────
  //
  // Each one checks the school is in a state it may move from, writes the new
  // status and isActive together, appends to the history, and answers with
  // the school as GET /platform/schools/:id shows it. The write is guarded by
  // the status the check saw, so two admins acting at once cannot both win.

  async approve(id: string, dto: ApproveSchoolDto, user: any) {
    const school = await this.loadForAction(id);
    this.assertFrom(school, ['pending', 'rejected'], 'اعتماد');
    const term = this.term(school, dto);
    const now = new Date();
    return this.transition(school, {
      ...statusPatch(term.status),
      subscriptionPlan: term.plan,
      subscriptionStartedAt: now,
      subscriptionEndsAt: term.endsAt,
      statusReason: '',
    }, this.termEvent('approved', now, user, term, dto));
  }

  async reject(id: string, dto: RejectSchoolDto, user: any) {
    const school = await this.loadForAction(id);
    this.assertFrom(school, ['pending'], 'رفض');
    const reason = String(dto?.reason ?? '').trim();
    if (!reason) throw new BadRequestException('سبب الرفض مطلوب');
    const now = new Date();
    return this.transition(school, { ...statusPatch('rejected'), statusReason: reason }, {
      action: 'rejected', at: now, by: actorId(user), status: 'rejected', note: reason,
    });
  }

  async renew(id: string, dto: RenewSchoolDto, user: any) {
    const school = await this.loadForAction(id);
    this.assertFrom(school, ['trialing', 'active', 'expired', 'suspended'], 'تجديد اشتراك');
    const term = this.term(school, dto);
    const now = new Date();
    return this.transition(school, {
      ...statusPatch(term.status),
      subscriptionPlan: term.plan,
      subscriptionEndsAt: term.endsAt,
      statusReason: '',
      // Schools from before subscriptions never had a start date.
      ...(school.subscriptionStartedAt ? {} : { subscriptionStartedAt: now }),
    }, this.termEvent('renewed', now, user, term, dto));
  }

  async suspend(id: string, dto: SuspendSchoolDto | undefined, user: any) {
    const school = await this.loadForAction(id);
    this.assertFrom(school, ['trialing', 'active'], 'إيقاف');
    // The web in production sends no body; its suspension has no reason.
    const reason = String(dto?.reason ?? '').trim();
    const now = new Date();
    return this.transition(school, { ...statusPatch('suspended'), statusReason: reason }, {
      action: 'suspended', at: now, by: actorId(user), status: 'suspended', ...(reason ? { note: reason } : {}),
    });
  }

  async activate(id: string, dto: ActivateSchoolDto | undefined, user: any) {
    const school = await this.loadForAction(id);
    this.assertFrom(school, ['suspended', 'expired'], 'إعادة تفعيل');
    const now = new Date();

    let endsAt: Date | null = school.subscriptionEndsAt ? new Date(school.subscriptionEndsAt) : null;
    if (dto?.endsAt) {
      endsAt = this.endDate(dto.endsAt);
    } else if (endsAt && endsAt.getTime() <= now.getTime()) {
      throw new ConflictException('انتهى تاريخ اشتراك المدرسة، يرجى تحديد تاريخ انتهاء جديد لإعادة تفعيلها.');
    }

    const status = lastTermStatus(school.subscriptionHistory);
    return this.transition(school, {
      ...statusPatch(status),
      subscriptionEndsAt: endsAt,
      statusReason: '',
    }, { action: 'reactivated', at: now, by: actorId(user), status, endsAt });
  }

  async updateNotes(id: string, dto: SchoolNotesDto) {
    const school = await this.loadForAction(id);
    await this.schoolModel
      .updateOne({ _id: school._id }, { $set: { adminNotes: String(dto.adminNotes ?? '').trim() } })
      .setOptions({ skipTenantScope: true });
    return this.findOne(id);
  }

  /** PATCH /platform/schools/:id. History only when the plan or end date move. */
  async edit(id: string, dto: UpdateSchoolDto, user: any) {
    const school = await this.loadForAction(id);
    const set: Record<string, any> = {};

    for (const key of ['name', 'phone', 'email', 'city', 'contactName'] as const) {
      if (dto[key] !== undefined) set[key] = dto[key];
    }

    let termChanged = false;
    if (dto.plan !== undefined && dto.plan !== school.subscriptionPlan) {
      set.subscriptionPlan = dto.plan;
      termChanged = true;
    }
    if (dto.endsAt !== undefined) {
      const endsAt = this.endDate(dto.endsAt);
      const current = school.subscriptionEndsAt ? new Date(school.subscriptionEndsAt).getTime() : null;
      if (current !== endsAt.getTime()) {
        set.subscriptionEndsAt = endsAt;
        termChanged = true;
      }
    }

    if (Object.keys(set).length === 0) return this.findOne(id);

    const now = new Date();
    return this.transition(school, set, termChanged
      ? {
          action: 'edited',
          at: now,
          by: actorId(user),
          status: school.subscriptionStatus,
          plan: set.subscriptionPlan ?? school.subscriptionPlan,
          endsAt: set.subscriptionEndsAt ?? school.subscriptionEndsAt ?? null,
        }
      : null);
  }

  /** Sets the OWNER's password. The password is never logged or returned. */
  async setOwnerPassword(id: string, dto: OwnerPasswordDto) {
    const school = await this.loadForAction(id);
    const owner =
      (school.ownerId
        ? await this.adminModel
            .findOne({ _id: school.ownerId, schoolId: school._id, role: 'OWNER' }, { _id: 1 })
            .setOptions({ skipTenantScope: true })
            .lean()
        : null) ??
      (await this.adminModel
        .findOne({ schoolId: school._id, role: 'OWNER' }, { _id: 1 })
        .setOptions({ skipTenantScope: true })
        .lean());
    if (!owner) throw new NotFoundException('لا يوجد حساب مالك لهذه المدرسة');

    const hashed = await PasswordUtil.hash(dto.newPassword);
    await this.adminModel
      .updateOne({ _id: owner._id }, { $set: { password: hashed } })
      .setOptions({ skipTenantScope: true });
    return this.findOne(id);
  }

  /**
   * Hard delete, only for a request that never became a school. Pending and
   * rejected schools have never been signed in to, so the school, its admins
   * and the permission rows register made are everything there is.
   */
  async remove(id: string) {
    const school = await this.loadForAction(id);
    this.assertFrom(school, ['pending', 'rejected'], 'حذف');

    // Guarded by status, so an approval landing first wins and nothing is deleted.
    const deleted = await this.schoolModel
      .deleteOne({ _id: school._id, subscriptionStatus: { $in: ['pending', 'rejected'] } })
      .setOptions({ skipTenantScope: true });
    if (deleted.deletedCount === 0) {
      throw new ConflictException('تغيّرت حالة المدرسة أثناء تنفيذ الطلب، يرجى تحديث الصفحة والمحاولة مجددًا.');
    }
    await Promise.all([
      this.adminModel.deleteMany({ schoolId: school._id }).setOptions({ skipTenantScope: true }),
      this.permissionModel.deleteMany({ schoolId: school._id }).setOptions({ skipTenantScope: true }),
    ]);
    return { id: String(school._id), deleted: true };
  }

  // ── Expiry ─────────────────────────────────────────────────────────────

  /** Flip one school to expired if it is still live past its end date. */
  async expire(id: string | Types.ObjectId): Promise<boolean> {
    return expireSchool(this.schoolModel, id);
  }

  /**
   * Hourly. Login and TenantGuard already block a school the moment its end
   * date passes; this makes the status say so too, for the list and the tabs.
   * Safe to run any number of times: expire() only matches a school still due.
   */
  @Cron('5 * * * *', { name: 'school-subscription-expiry' })
  async expireDueSchools(now: Date = new Date()): Promise<number> {
    try {
      const due = await this.schoolModel
        .find(dueForExpiryFilter(now), { _id: 1 })
        .setOptions({ skipTenantScope: true })
        .lean();
      let flipped = 0;
      for (const school of due) {
        if (await expireSchool(this.schoolModel, school._id as any, now)) flipped++;
      }
      if (flipped) this.logger.log(`Subscription expiry: ${flipped} school(s) expired.`);
      return flipped;
    } catch (error) {
      this.logger.error(`Subscription expiry failed: ${(error as Error)?.message ?? error}`);
      return 0;
    }
  }

  // ── The school's own view ──────────────────────────────────────────────

  async mySubscription(schoolId: string) {
    const school = await this.schoolModel
      .findById(schoolId, { subscriptionStatus: 1, subscriptionPlan: 1, subscriptionEndsAt: 1 })
      .setOptions({ skipTenantScope: true })
      .lean();
    if (!school) throw new NotFoundException('المدرسة غير موجودة');
    const endsAt = (school as any).subscriptionEndsAt ?? null;
    return {
      status: school.subscriptionStatus,
      plan: school.subscriptionPlan,
      endsAt,
      daysLeft: daysLeft(endsAt),
    };
  }

  // ── Helpers for the actions ────────────────────────────────────────────

  private async loadForAction(id: string): Promise<any> {
    validateObjectId(id, 'معرف المدرسة');
    const school = await this.schoolModel.findById(id).setOptions({ skipTenantScope: true }).lean();
    if (!school) throw new NotFoundException(`المدرسة بمعرف ${id} غير موجودة`);
    return school;
  }

  private assertFrom(school: any, allowed: string[], action: string) {
    if (!allowed.includes(school.subscriptionStatus)) {
      const label = STATUS_LABELS[school.subscriptionStatus] ?? school.subscriptionStatus;
      throw new ConflictException(`لا يمكن ${action} مدرسة حالتها «${label}».`);
    }
  }

  /** YYYY-MM-DD, today or later in Riyadh, as the end of that day there. */
  private endDate(day: string): Date {
    if (!isDateKey(day)) throw new BadRequestException('تاريخ انتهاء الاشتراك غير صحيح');
    if (day < todayAtSchool()) {
      throw new BadRequestException('تاريخ انتهاء الاشتراك يجب أن يكون اليوم أو بعده');
    }
    return endOfSchoolDay(day);
  }

  /**
   * Status, plan and end date from an approve/renew body. A trial is plan
   * 'trial'; a paid term without a plan keeps the school's paid plan, or is
   * 'paid' if it had none.
   */
  private term(school: any, dto: SubscriptionTermDto) {
    const status: SubscriptionStatus = dto.type === 'trial' ? 'trialing' : 'active';
    const current = school.subscriptionPlan;
    const plan =
      dto.plan ?? (dto.type === 'trial' ? 'trial' : current && current !== 'trial' ? current : 'paid');
    return { status, plan, endsAt: this.endDate(dto.endsAt) };
  }

  private termEvent(
    action: 'approved' | 'renewed',
    at: Date,
    user: any,
    term: { status: string; plan: string; endsAt: Date },
    dto: SubscriptionTermDto,
  ) {
    return {
      action,
      at,
      by: actorId(user),
      status: term.status,
      plan: term.plan,
      endsAt: term.endsAt,
      amount: dto.amount ?? null,
      currency: 'SAR',
      ...(dto.note ? { note: dto.note } : {}),
    };
  }

  private async transition(school: any, set: Record<string, any>, event: Record<string, any> | null) {
    const result = await this.schoolModel
      .updateOne(
        { _id: school._id, subscriptionStatus: school.subscriptionStatus },
        { $set: set, ...(event ? { $push: { subscriptionHistory: event } } : {}) },
      )
      .setOptions({ skipTenantScope: true });
    if (result.matchedCount === 0) {
      throw new ConflictException('تغيّرت حالة المدرسة أثناء تنفيذ الطلب، يرجى تحديث الصفحة والمحاولة مجددًا.');
    }
    return this.findOne(String(school._id));
  }

  // ── Settings ───────────────────────────────────────────────────────────

  async getMySettings(schoolId: string) {
    const school = await this.schoolModel
      .findById(schoolId, { settings: 1 })
      .setOptions({ skipTenantScope: true })
      .lean();
    if (!school) {
      throw new NotFoundException(`المدرسة غير موجودة`);
    }
    return withDerivedWorkStartTime(school.settings);
  }

  async updateMySettings(schoolId: string, settingsDto: Partial<Record<string, any>>) {
    if (settingsDto.gradingSystem !== undefined) {
      const current = await gradingSystemOf(this.schoolModel.db, schoolId);
      if (settingsDto.gradingSystem !== current) {
        await assertGradingSystemMayChange(this.schoolModel.db, schoolId);
      }
    }

    if (settingsDto.teacherCheckInEnabled === true || settingsDto.staffCheckInEnabled === true) {
      const school = await this.schoolModel
        .findById(schoolId, { settings: 1 })
        .setOptions({ skipTenantScope: true })
        .lean();

      const effectiveLocation = settingsDto.location !== undefined ? settingsDto.location : school?.settings?.location;
      if (!effectiveLocation || typeof effectiveLocation.lat !== 'number' || typeof effectiveLocation.lng !== 'number') {
        throw new BadRequestException('لا يمكن تفعيل خدمة التسجيل الذاتي دون تحديد موقع المدرسة');
      }
    }

    /*
     * workStartTime is the shape this setting shipped in first, and a client
     * is already sending it. It is one time for the whole week, which cannot
     * express a short day or a day off, so the stored model is workSchedule —
     * seven days, each with its own hours and an isWorkingDay flag.
     *
     * Rather than break the client that got there first, a workStartTime is
     * translated into the schedule here. Both keys in one request is a
     * contradiction, so the explicit schedule wins and the shorthand is
     * dropped.
     */
    const dto: Record<string, any> = { ...settingsDto };
    if (dto.workStartTime !== undefined) {
      const shorthand = dto.workStartTime;
      delete dto.workStartTime;

      if (dto.workSchedule === undefined) {
        const existing = await this.schoolModel
          .findById(schoolId, { settings: 1 })
          .setOptions({ skipTenantScope: true })
          .lean();

        dto.workSchedule = applyStartTimeToSchedule(
          (existing?.settings as any)?.workSchedule,
          shorthand,
        );
      }
    }

    /*
     * Holidays are stored clean: UTC midnight, ends the right way round, in
     * date order.
     *
     * Mongoose would cast the strings anyway, but a range entered backwards
     * would then sit in the database looking like a mistake nobody made, and
     * every reader would have to sort the list for itself.
     */
    if (Array.isArray(dto.holidays)) {
      dto.holidays = normaliseHolidays(dto.holidays);
    }

    const updateFields: Record<string, any> = {};
    for (const [key, value] of Object.entries(dto)) {
      updateFields[`settings.${key}`] = value;
    }

    const updated = await this.schoolModel
      .findByIdAndUpdate(schoolId, { $set: updateFields }, { new: true, select: 'settings' })
      .setOptions({ skipTenantScope: true })
      .lean();

    if (!updated) {
      throw new NotFoundException(`المدرسة غير موجودة`);
    }

    if (settingsDto.localNationalityCodes && this.financialRecordService) {
      await this.financialRecordService.recalculateForSchool(schoolId);
    }

    return withDerivedWorkStartTime(updated.settings);
  }
}

/** The platform admin acting, from the JWT user (JwtStrategy maps sub → userId). */
function actorId(user: any): Types.ObjectId | null {
  const id = user?.userId ?? user?.sub;
  return id && Types.ObjectId.isValid(id) ? new Types.ObjectId(String(id)) : null;
}

function ownerSummary(owner: any) {
  return {
    id: owner._id,
    username: owner.username,
    email: owner.email,
    fullName: owner.fullName ?? '',
  };
}

/**
 * The live status a reactivated school returns to: whatever its last
 * approve or renew granted — trialing for a trial, active otherwise. A
 * school with no such entry (it predates subscriptions) returns to active,
 * as the old activate route always did.
 */
function lastTermStatus(history: any[] | undefined): SubscriptionStatus {
  const events = Array.isArray(history) ? history : [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.action === 'approved' || e?.action === 'renewed') {
      return (LIVE_STATUSES as string[]).includes(e.status) ? (e.status as SubscriptionStatus) : 'active';
    }
  }
  return 'active';
}

/** UTC midnight for a YYYY-MM-DD, which is how every date here is keyed. */
function holidayDate(value: any): Date | null {
  if (!value) return null;
  const text = String(value).trim();
  const parsed = new Date(
    /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00.000Z` : text,
  );
  if (Number.isNaN(parsed.getTime())) return null;
  return new Date(
    Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()),
  );
}

function normaliseHolidays(rows: any[]): any[] {
  const cleaned: any[] = [];

  for (const row of rows) {
    const start = holidayDate(row?.startDate);
    // A missing end is a single day, which is what somebody adding "اليوم
    // الوطني" means and should not have to say twice.
    const end = holidayDate(row?.endDate) ?? start;
    if (!start || !end) continue;

    const name = String(row?.name ?? '').trim();
    if (!name) continue;

    cleaned.push({
      name,
      startDate: start <= end ? start : end,
      endDate: start <= end ? end : start,
    });
  }

  return cleaned.sort(
    (a, b) => a.startDate.getTime() - b.startDate.getTime(),
  );
}

/**
 * Set one start time across the week, in the shape the schedule stores.
 *
 * With no schedule yet, all seven days are created as working days — exactly
 * what a single workStartTime meant, since it had no notion of a day off. The
 * school marks its weekend when it edits the schedule properly.
 *
 * null clears the start times and leaves the working/not-working flags alone.
 */
function applyStartTimeToSchedule(
  existing: any[] | undefined,
  startTime: string | null,
): any[] {
  const base =
    Array.isArray(existing) && existing.length
      ? existing.map((d) => ({
          day: d.day,
          isWorkingDay: d.isWorkingDay !== false,
          startTime: d.startTime ?? null,
          endTime: d.endTime ?? null,
        }))
      : WEEKDAYS.map((day) => ({
          day,
          isWorkingDay: true,
          startTime: null,
          endTime: null,
        }));

  return base.map((d) => ({
    ...d,
    // A day off has no hours to set, whatever the shorthand says.
    startTime: d.isWorkingDay ? startTime : null,
  }));
}

/**
 * Report the week's start time as a single value when there is one.
 *
 * A client written against the original shape reads `workStartTime` back after
 * saving. Returning null when the working days genuinely differ is the honest
 * answer — a short Thursday cannot be reported as one time, and picking one of
 * them would be a lie the client would then write back over the others.
 */
function withDerivedWorkStartTime(settings: any): any {
  if (!settings) return settings;

  const schedule = settings.workSchedule;
  if (!Array.isArray(schedule) || schedule.length === 0) {
    return { ...settings, workStartTime: null };
  }

  const startTimes = schedule
    .filter((d: any) => d?.isWorkingDay !== false)
    .map((d: any) => d?.startTime ?? null);

  const allSame =
    startTimes.length > 0 && startTimes.every((t) => t === startTimes[0]);

  return { ...settings, workStartTime: allSame ? startTimes[0] : null };
}
