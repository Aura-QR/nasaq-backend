import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { MongooseModule, getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Model, Types } from 'mongoose';
import * as request from 'supertest';
import { Admin, AdminSchema } from '../../admin/schemas/admin.schema';
import { AuthController } from '../../auth/auth.controller';
import { AuthService } from '../../auth/auth.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { JwtStrategy } from '../../auth/strategies/jwt.strategy';
import { PasswordUtil } from '../../auth/utils/password.util';
import { todayAtSchool } from '../../common/utils/school-date.util';
import { EmailService } from '../../email/email.service';
import { GlobalExceptionFilter } from '../../filters/http-exception.filter';
import { ResponseInterceptor } from '../../interceptors/response.interceptor';
import { PermissionsModule } from '../../permissions/permissions.module';
import { Permission, PermissionSchema } from '../../permissions/schemas/permission.schema';
import { Student, StudentSchema } from '../../students/schemas/student.schema';
import { Teacher, TeacherSchema } from '../../teachers/schemas/teacher.schema';
import { TenantGuard } from '../../tenancy/guards/tenant.guard';
import { TenantContextInterceptor } from '../../tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../tenancy/tenant-context.service';
import { PlatformAdmin, PlatformAdminSchema } from '../platform-admins/schemas/platform-admin.schema';
import { SCHOOL_BLOCKS } from './school-subscription.util';
import { School, SchoolSchema } from './schemas/school.schema';
import { REGISTERED_MESSAGE, SchoolsService } from './schools.service';
import { SchoolsController } from './schools.controller';

// Always a new, isolated local database. Never the application's MONGODB_URI.
const dbName = `nasaq_school_subscriptions_test_${new Types.ObjectId()}`;
const secret = 'school-subscriptions-integration-test-secret';
const PASSWORD = 'Secret123';
const NOTIFY = 'platform-team@example.invalid';

/** YYYY-MM-DD in Riyadh, `offset` days from today. */
const day = (offset = 0) => {
  const d = new Date(`${todayAtSchool()}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};
/** How an end date is stored: 23:59:59.999 Riyadh = 20:59:59.999 UTC. */
const storedEnd = (d: string) => `${d}T20:59:59.999Z`;

describe('School sign-up approval and subscriptions (isolated local MongoDB)', () => {
  let app: INestApplication;
  let connection: Connection;
  let jwt: JwtService;
  let service: SchoolsService;
  let schools: Model<School>;
  let admins: Model<Admin>;
  let permissions: Model<Permission>;
  let passwordHash: string;
  let previousNotify: string | undefined;

  const platformAdminId = new Types.ObjectId();
  const emailService = {
    sendNewSchoolRequest: jest.fn().mockResolvedValue(undefined),
    sendPasswordResetOtp: jest.fn().mockResolvedValue(undefined),
  };

  const http = () => request(app.getHttpServer());
  const superToken = () =>
    jwt.sign({ sub: String(platformAdminId), email: 'platform@example.invalid', role: 'SUPER_ADMIN', schoolId: null });
  const schoolToken = (schoolId: Types.ObjectId, role = 'OWNER', sub = new Types.ObjectId()) =>
    jwt.sign({ sub: String(sub), email: 'owner@example.invalid', role, schoolId: String(schoolId), permissions: ['*'] });
  const platform = {
    get: (path: string) => http().get(path).set('Authorization', `Bearer ${superToken()}`),
    post: (path: string) => http().post(path).set('Authorization', `Bearer ${superToken()}`),
    patch: (path: string) => http().patch(path).set('Authorization', `Bearer ${superToken()}`),
    delete: (path: string) => http().delete(path).set('Authorization', `Bearer ${superToken()}`),
  };
  const login = (identifier: string, password = PASSWORD) => http().post('/auth/login').send({ identifier, password });

  let seq = 0;
  /** A school with an OWNER who signs in as `owner-<n>` / PASSWORD. */
  const makeSchool = async (fields: Record<string, any> = {}) => {
    seq += 1;
    const _id = new Types.ObjectId();
    const ownerId = new Types.ObjectId();
    await schools.collection.insertOne({
      _id,
      name: `مدرسة ${seq}`,
      slug: `school-${seq}-${_id}`,
      email: `school${seq}@example.invalid`,
      subscriptionPlan: 'trial',
      subscriptionStatus: 'trialing',
      isActive: true,
      ownerId,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...fields,
    });
    await admins.collection.insertOne({
      _id: ownerId,
      username: `owner-${seq}`,
      email: `owner${seq}@example.invalid`,
      password: passwordHash,
      role: 'OWNER',
      fullName: `مالك ${seq}`,
      schoolId: _id,
    });
    return { id: _id, ownerId, username: `owner-${seq}` };
  };
  const reload = (id: Types.ObjectId | string) => schools.findById(id).lean() as Promise<any>;

  beforeAll(async () => {
    previousNotify = process.env.PLATFORM_NOTIFY_EMAIL;
    process.env.PLATFORM_NOTIFY_EMAIL = NOTIFY;

    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot('mongodb://127.0.0.1:27017', { dbName, autoIndex: false }),
        MongooseModule.forFeature([
          { name: School.name, schema: SchoolSchema },
          { name: Admin.name, schema: AdminSchema },
          { name: Permission.name, schema: PermissionSchema },
          { name: PlatformAdmin.name, schema: PlatformAdminSchema },
          { name: Student.name, schema: StudentSchema },
          { name: Teacher.name, schema: TeacherSchema },
        ]),
        PermissionsModule,
        JwtModule.register({ secret }),
      ],
      controllers: [SchoolsController, AuthController],
      providers: [
        SchoolsService,
        AuthService,
        JwtStrategy,
        Reflector,
        TenantContextService,
        { provide: ConfigService, useValue: new ConfigService({ JWT_SECRET: secret }) },
        { provide: EmailService, useValue: emailService },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: TenantGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    app.useGlobalInterceptors(new TenantContextInterceptor(), new ResponseInterceptor());
    await app.init();

    connection = moduleRef.get(getConnectionToken());
    jwt = moduleRef.get(JwtService);
    service = moduleRef.get(SchoolsService);
    schools = connection.model(School.name);
    admins = connection.model(Admin.name);
    permissions = connection.model(Permission.name);
    passwordHash = await PasswordUtil.hash(PASSWORD);
  }, 30000);

  afterAll(async () => {
    if (previousNotify === undefined) delete process.env.PLATFORM_NOTIFY_EMAIL;
    else process.env.PLATFORM_NOTIFY_EMAIL = previousNotify;
    if (connection?.name === dbName && /^nasaq_school_subscriptions_test_[a-f\d]{24}$/.test(connection.name)) {
      await connection.dropDatabase();
    }
    await app?.close();
  });

  beforeEach(async () => {
    emailService.sendNewSchoolRequest.mockReset().mockResolvedValue(undefined);
    await Promise.all(
      ['schools', 'admins', 'permissions', 'platformadmins', 'students', 'teachers'].map((c) =>
        connection.collection(c).deleteMany({}),
      ),
    );
    await connection.collection('platformadmins').insertOne({
      _id: platformAdminId,
      name: 'مشرف المنصة',
      email: 'platform@example.invalid',
      password: passwordHash,
      role: 'SUPER_ADMIN',
      isActive: true,
    });
  });

  // ── 1, 9. Register ─────────────────────────────────────────────────────

  describe('POST /schools/register', () => {
    const body = (n: number, extra: Record<string, any> = {}) => ({
      schoolName: `مدرسة الطلب ${n}`,
      slug: `request-${n}`,
      schoolEmail: `request${n}@example.invalid`,
      phone: '0500000000',
      ownerName: 'سارة أحمد',
      ownerUsername: `request${n}`,
      ownerEmail: `request-owner${n}@example.invalid`,
      ownerPassword: PASSWORD,
      city: 'الرياض',
      expectedStudents: 350,
      message: 'نرغب في تجربة النظام',
      ...extra,
    });

    it('creates a pending, switched-off school, saves the owner name, returns no token', async () => {
      const res = await http().post('/schools/register').send(body(1)).expect(201);

      expect(JSON.stringify(res.body)).not.toContain('accessToken');
      expect(res.body.message).toBe(REGISTERED_MESSAGE);
      expect(res.body.data).toEqual({
        status: 'pending',
        school: { id: expect.any(String), name: 'مدرسة الطلب 1' },
        message: REGISTERED_MESSAGE,
      });

      const school = await reload(res.body.data.school.id);
      expect(school).toMatchObject({
        subscriptionStatus: 'pending',
        isActive: false,
        contactName: 'سارة أحمد',
        city: 'الرياض',
        expectedStudents: 350,
        requestMessage: 'نرغب في تجربة النظام',
        subscriptionEndsAt: null,
      });
      expect(school.subscriptionHistory).toHaveLength(1);
      expect(school.subscriptionHistory[0]).toMatchObject({ action: 'registered', by: null, status: 'pending' });

      const owner = await admins.findOne({ schoolId: school._id }).setOptions({ skipTenantScope: true }).lean();
      expect(owner).toMatchObject({ role: 'OWNER', fullName: 'سارة أحمد', username: 'request1' });
      expect(await permissions.countDocuments({ schoolId: school._id }).setOptions({ skipTenantScope: true })).toBe(3);

      expect(emailService.sendNewSchoolRequest).toHaveBeenCalledTimes(1);
      expect(emailService.sendNewSchoolRequest).toHaveBeenCalledWith(
        NOTIFY,
        expect.objectContaining({
          id: String(school._id),
          name: 'مدرسة الطلب 1',
          contactName: 'سارة أحمد',
          city: 'الرياض',
          expectedStudents: 350,
          requestMessage: 'نرغب في تجربة النظام',
        }),
      );

      // The owner cannot sign in until the request is approved.
      const blocked = await login('request1').expect(401);
      expect(blocked.body).toMatchObject({ code: 'SCHOOL_PENDING', message: SCHOOL_BLOCKS.pending.message });
    });

    it('still registers when the email fails, rejected or thrown', async () => {
      emailService.sendNewSchoolRequest.mockRejectedValueOnce(new Error('smtp down'));
      const first = await http().post('/schools/register').send(body(2)).expect(201);
      expect(first.body.data.status).toBe('pending');

      emailService.sendNewSchoolRequest.mockImplementationOnce(() => {
        throw new Error('transport exploded');
      });
      const second = await http().post('/schools/register').send(body(3)).expect(201);
      expect(second.body.data.status).toBe('pending');

      expect(await schools.countDocuments({ subscriptionStatus: 'pending' })).toBe(2);
    });

    it('skips the email when PLATFORM_NOTIFY_EMAIL is not set', async () => {
      delete process.env.PLATFORM_NOTIFY_EMAIL;
      try {
        await http().post('/schools/register').send(body(4)).expect(201);
        expect(emailService.sendNewSchoolRequest).not.toHaveBeenCalled();
      } finally {
        process.env.PLATFORM_NOTIFY_EMAIL = NOTIFY;
      }
    });

    it('validates the new request fields', async () => {
      await http().post('/schools/register').send(body(5, { expectedStudents: 0 })).expect(400);
      await http().post('/schools/register').send(body(6, { expectedStudents: 20001 })).expect(400);
      await http().post('/schools/register').send(body(7, { city: 'م'.repeat(81) })).expect(400);
      await http().post('/schools/register').send(body(8, { message: 'م'.repeat(1001) })).expect(400);
      // All three stay optional.
      const bare: Record<string, any> = body(9);
      for (const key of ['city', 'expectedStudents', 'message']) delete bare[key];
      await http().post('/schools/register').send(bare).expect(201);
    });
  });

  // ── 2. Login ───────────────────────────────────────────────────────────

  describe('login of a blocked school', () => {
    it.each(['pending', 'expired', 'suspended', 'rejected'] as const)('%s → 401 with its code', async (status) => {
      const school = await makeSchool({ subscriptionStatus: status, isActive: false });
      const res = await login(school.username).expect(401);
      expect(res.body).toMatchObject({ code: SCHOOL_BLOCKS[status].code, message: SCHOOL_BLOCKS[status].message });
      // The school is checked before the password, as before.
      const wrongPassword = await login(school.username, 'WrongPass1').expect(401);
      expect(wrongPassword.body.code).toBe(SCHOOL_BLOCKS[status].code);
    });

    it('a live school past its end date → 401 SCHOOL_EXPIRED, and it is expired on the spot', async () => {
      const school = await makeSchool({ subscriptionStatus: 'active', subscriptionEndsAt: new Date(Date.now() - 60_000) });
      const res = await login(school.username).expect(401);
      expect(res.body).toMatchObject({ code: 'SCHOOL_EXPIRED', message: SCHOOL_BLOCKS.expired.message });

      const after = await reload(school.id);
      expect(after).toMatchObject({ subscriptionStatus: 'expired', isActive: false });
      expect(after.subscriptionHistory.filter((e: any) => e.action === 'expired')).toHaveLength(1);
    });

    it('lets in a live school whose end date is ahead, or that has none', async () => {
      const ahead = await makeSchool({ subscriptionStatus: 'active', subscriptionEndsAt: new Date(Date.now() + 86_400_000) });
      const legacy = await makeSchool({ subscriptionStatus: 'trialing' });
      await login(ahead.username).expect(200);
      await login(legacy.username).expect(200);
    });
  });

  // ── 3. TenantGuard ─────────────────────────────────────────────────────

  describe('TenantGuard for a user already signed in', () => {
    it.each(['pending', 'expired', 'suspended', 'rejected'] as const)('%s → 403 with its code', async (status) => {
      const school = await makeSchool({ subscriptionStatus: status, isActive: false });
      const res = await http()
        .get('/schools/me/settings')
        .set('Authorization', `Bearer ${schoolToken(school.id)}`)
        .expect(403);
      expect(res.body).toMatchObject({ code: SCHOOL_BLOCKS[status].code, message: SCHOOL_BLOCKS[status].message });
    });

    it('a live school past its end date → 403 SCHOOL_EXPIRED, and it is expired on the spot', async () => {
      const school = await makeSchool({ subscriptionStatus: 'trialing', subscriptionEndsAt: new Date(Date.now() - 1000) });
      const res = await http()
        .get('/schools/me/settings')
        .set('Authorization', `Bearer ${schoolToken(school.id)}`)
        .expect(403);
      expect(res.body.code).toBe('SCHOOL_EXPIRED');
      expect(await reload(school.id)).toMatchObject({ subscriptionStatus: 'expired', isActive: false });
    });

    it('a legacy inactive status with no message of its own reads as suspended', async () => {
      const school = await makeSchool({ subscriptionStatus: 'cancelled', isActive: false });
      const res = await http()
        .get('/schools/me/settings')
        .set('Authorization', `Bearer ${schoolToken(school.id)}`)
        .expect(403);
      expect(res.body.code).toBe('SCHOOL_SUSPENDED');
    });
  });

  // ── 4. Approve ─────────────────────────────────────────────────────────

  describe('approve', () => {
    it('trial → trialing until the end of that day in Riyadh', async () => {
      const school = await makeSchool({ subscriptionStatus: 'pending', isActive: false });
      const endsAt = day(14);
      const res = await platform
        .post(`/platform/schools/${school.id}/approve`)
        .send({ type: 'trial', endsAt, note: 'تجربة أسبوعين' })
        .expect(201);

      expect(res.body.data).toMatchObject({
        subscriptionStatus: 'trialing',
        isActive: true,
        subscriptionPlan: 'trial',
        subscriptionEndsAt: storedEnd(endsAt),
        daysLeft: 14,
        statusReason: '',
        adminNotes: '',
        owner: { username: school.username, fullName: expect.any(String) },
      });
      expect(res.body.data.subscriptionStartedAt).toEqual(expect.any(String));
      expect(new Date(res.body.data.subscriptionEndsAt).getTime()).toBe(new Date(`${endsAt}T23:59:59.999+03:00`).getTime());
      expect(res.body.data.subscriptionHistory[0]).toMatchObject({
        action: 'approved',
        status: 'trialing',
        by: String(platformAdminId),
        byName: 'مشرف المنصة',
        note: 'تجربة أسبوعين',
        currency: 'SAR',
      });
      await login(school.username).expect(200);
    });

    it('paid → active, with the amount in the history', async () => {
      const school = await makeSchool({ subscriptionStatus: 'rejected', isActive: false, statusReason: 'بيانات ناقصة' });
      const res = await platform
        .post(`/platform/schools/${school.id}/approve`)
        .send({ type: 'paid', plan: 'premium', endsAt: day(365), amount: 12000 })
        .expect(201);
      expect(res.body.data).toMatchObject({ subscriptionStatus: 'active', isActive: true, subscriptionPlan: 'premium', statusReason: '' });
      expect(res.body.data.subscriptionHistory[0]).toMatchObject({ action: 'approved', amount: 12000, plan: 'premium' });
    });

    it('refuses an active school (409), a past end date and a date that does not exist (400)', async () => {
      const active = await makeSchool({ subscriptionStatus: 'active' });
      const conflict = await platform
        .post(`/platform/schools/${active.id}/approve`)
        .send({ type: 'paid', endsAt: day(30) })
        .expect(409);
      expect(conflict.body.message).toContain('نشطة');

      const pending = await makeSchool({ subscriptionStatus: 'pending', isActive: false });
      await platform.post(`/platform/schools/${pending.id}/approve`).send({ type: 'trial', endsAt: day(-1) }).expect(400);
      await platform.post(`/platform/schools/${pending.id}/approve`).send({ type: 'trial', endsAt: '2027-02-30' }).expect(400);
      await platform.post(`/platform/schools/${pending.id}/approve`).send({ type: 'trial' }).expect(400);
      await platform.post(`/platform/schools/${pending.id}/approve`).send({ type: 'free', endsAt: day(3) }).expect(400);
      // Today itself is allowed.
      await platform.post(`/platform/schools/${pending.id}/approve`).send({ type: 'trial', endsAt: day(0) }).expect(201);
    });

    it('is platform-only', async () => {
      const school = await makeSchool({ subscriptionStatus: 'pending', isActive: false });
      const other = await makeSchool();
      await http()
        .post(`/platform/schools/${school.id}/approve`)
        .set('Authorization', `Bearer ${schoolToken(other.id)}`)
        .send({ type: 'trial', endsAt: day(3) })
        .expect(403);
    });
  });

  // ── 5. Reject and delete ───────────────────────────────────────────────

  describe('reject and delete', () => {
    it('reject needs a reason, and stores it', async () => {
      const school = await makeSchool({ subscriptionStatus: 'pending', isActive: false });
      await platform.post(`/platform/schools/${school.id}/reject`).send({}).expect(400);
      await platform.post(`/platform/schools/${school.id}/reject`).send({ reason: '   ' }).expect(400);

      const res = await platform
        .post(`/platform/schools/${school.id}/reject`)
        .send({ reason: 'طلب مكرر' })
        .expect(201);
      expect(res.body.data).toMatchObject({ subscriptionStatus: 'rejected', isActive: false, statusReason: 'طلب مكرر' });
      expect(res.body.data.subscriptionHistory[0]).toMatchObject({ action: 'rejected', note: 'طلب مكرر' });

      // Only a pending request can be rejected.
      await platform.post(`/platform/schools/${school.id}/reject`).send({ reason: 'مرة أخرى' }).expect(409);
    });

    it('deletes a pending request with its admins and permissions', async () => {
      const school = await makeSchool({ subscriptionStatus: 'pending', isActive: false });
      await permissions.collection.insertOne({ role: 'TEACHER', schoolId: school.id, permissions: {} });

      const res = await platform.delete(`/platform/schools/${school.id}`).expect(200);
      expect(res.body.data).toEqual({ id: String(school.id), deleted: true });
      expect(await schools.countDocuments({ _id: school.id })).toBe(0);
      expect(await admins.collection.countDocuments({ schoolId: school.id })).toBe(0);
      expect(await permissions.collection.countDocuments({ schoolId: school.id })).toBe(0);
    });

    it('refuses to delete an active school', async () => {
      const school = await makeSchool({ subscriptionStatus: 'active' });
      await platform.delete(`/platform/schools/${school.id}`).expect(409);
      expect(await schools.countDocuments({ _id: school.id })).toBe(1);
      expect(await admins.collection.countDocuments({ schoolId: school.id })).toBe(1);
    });
  });

  // ── 6. Renew, suspend, activate ────────────────────────────────────────

  describe('renew, suspend and activate', () => {
    it('activating an expired school needs a new end date', async () => {
      const school = await makeSchool({
        subscriptionStatus: 'expired',
        isActive: false,
        subscriptionEndsAt: new Date(Date.now() - 86_400_000),
      });
      const refused = await platform.patch(`/platform/schools/${school.id}/activate`).send({}).expect(409);
      expect(refused.body.message).toContain('تاريخ انتهاء جديد');

      const endsAt = day(60);
      const res = await platform.patch(`/platform/schools/${school.id}/activate`).send({ endsAt }).expect(200);
      expect(res.body.data).toMatchObject({ subscriptionStatus: 'active', isActive: true, subscriptionEndsAt: storedEnd(endsAt) });
      expect(res.body.data.subscriptionHistory[0]).toMatchObject({ action: 'reactivated', status: 'active' });
    });

    it('returns to trialing when the last term granted was a trial', async () => {
      const school = await makeSchool({ subscriptionStatus: 'pending', isActive: false });
      await platform.post(`/platform/schools/${school.id}/approve`).send({ type: 'trial', endsAt: day(10) }).expect(201);
      await platform.patch(`/platform/schools/${school.id}/suspend`).send({ reason: 'لم يتم التواصل' }).expect(200);
      const res = await platform.patch(`/platform/schools/${school.id}/activate`).send({}).expect(200);
      expect(res.body.data).toMatchObject({ subscriptionStatus: 'trialing', isActive: true, statusReason: '' });
    });

    it('keeps the old empty-body suspend and activate working', async () => {
      const school = await makeSchool({ subscriptionStatus: 'trialing' });
      const suspended = await platform.patch(`/platform/schools/${school.id}/suspend`).expect(200);
      expect(suspended.body.data).toMatchObject({ subscriptionStatus: 'suspended', isActive: false, statusReason: '' });

      const blocked = await login(school.username).expect(401);
      expect(blocked.body.code).toBe('SCHOOL_SUSPENDED');

      const activated = await platform.patch(`/platform/schools/${school.id}/activate`).expect(200);
      expect(activated.body.data).toMatchObject({ subscriptionStatus: 'active', isActive: true, subscriptionEndsAt: null });
      await login(school.username).expect(200);
    });

    it('suspend only from a live school', async () => {
      const school = await makeSchool({ subscriptionStatus: 'pending', isActive: false });
      await platform.patch(`/platform/schools/${school.id}/suspend`).send({ reason: 'x' }).expect(409);
    });

    it('renews an expired school, and a legacy one gets a start date', async () => {
      const school = await makeSchool({
        subscriptionStatus: 'expired',
        isActive: false,
        subscriptionEndsAt: new Date(Date.now() - 86_400_000),
      });
      const endsAt = day(180);
      const res = await platform
        .post(`/platform/schools/${school.id}/renew`)
        .send({ type: 'paid', endsAt, amount: 5000, note: 'تجديد نصف سنوي' })
        .expect(201);
      expect(res.body.data).toMatchObject({
        subscriptionStatus: 'active',
        isActive: true,
        subscriptionPlan: 'paid',
        subscriptionEndsAt: storedEnd(endsAt),
      });
      expect(res.body.data.subscriptionStartedAt).toEqual(expect.any(String));
      expect(res.body.data.subscriptionHistory[0]).toMatchObject({ action: 'renewed', amount: 5000, currency: 'SAR' });

      // Renewing is not how a request is approved.
      const pending = await makeSchool({ subscriptionStatus: 'pending', isActive: false });
      await platform.post(`/platform/schools/${pending.id}/renew`).send({ type: 'paid', endsAt }).expect(409);
    });
  });

  // ── Edit, notes, owner password, detail ────────────────────────────────

  describe('edit, notes and owner password', () => {
    it('records an edit only when the plan or end date moves', async () => {
      const school = await makeSchool({ subscriptionStatus: 'active' });
      const renamed = await platform.patch(`/platform/schools/${school.id}`).send({ name: 'اسم جديد', city: 'جدة' }).expect(200);
      expect(renamed.body.data).toMatchObject({ name: 'اسم جديد', city: 'جدة' });
      expect(renamed.body.data.subscriptionHistory).toHaveLength(0);

      const moved = await platform.patch(`/platform/schools/${school.id}`).send({ plan: 'premium', endsAt: day(90) }).expect(200);
      expect(moved.body.data.subscriptionHistory).toHaveLength(1);
      expect(moved.body.data.subscriptionHistory[0]).toMatchObject({ action: 'edited', plan: 'premium', endsAt: storedEnd(day(90)) });

      // Status is no longer something a PATCH can set.
      await platform.patch(`/platform/schools/${school.id}`).send({ isActive: false }).expect(400);
      await platform.patch(`/platform/schools/${school.id}`).send({ subscriptionStatus: 'active' }).expect(400);
    });

    it('saves notes without a history entry', async () => {
      const school = await makeSchool({ subscriptionStatus: 'pending', isActive: false });
      const res = await platform.patch(`/platform/schools/${school.id}/notes`).send({ adminNotes: 'اتصلنا يوم الأحد' }).expect(200);
      expect(res.body.data).toMatchObject({ adminNotes: 'اتصلنا يوم الأحد', subscriptionHistory: [] });
      await platform.patch(`/platform/schools/${school.id}/notes`).send({ adminNotes: 'x'.repeat(4001) }).expect(400);
    });

    it("sets the owner's password", async () => {
      const school = await makeSchool({ subscriptionStatus: 'active' });
      await platform.post(`/platform/schools/${school.id}/owner-password`).send({ newPassword: '12345' }).expect(400);
      const res = await platform.post(`/platform/schools/${school.id}/owner-password`).send({ newPassword: 'NewPass456' }).expect(201);
      expect(JSON.stringify(res.body)).not.toContain('NewPass456');
      await login(school.username, 'NewPass456').expect(200);
      await login(school.username, PASSWORD).expect(401);
    });

    it('detail lists the history newest first', async () => {
      const school = await makeSchool({ subscriptionStatus: 'pending', isActive: false });
      await platform.post(`/platform/schools/${school.id}/approve`).send({ type: 'trial', endsAt: day(7) }).expect(201);
      await platform.post(`/platform/schools/${school.id}/renew`).send({ type: 'paid', endsAt: day(30) }).expect(201);
      const res = await platform.get(`/platform/schools/${school.id}`).expect(200);
      expect(res.body.data.subscriptionHistory.map((e: any) => e.action)).toEqual(['renewed', 'approved']);
      expect(res.body.data).toMatchObject({ daysLeft: 30, owner: { fullName: expect.any(String) } });
    });
  });

  // ── 7. Expiry job ──────────────────────────────────────────────────────

  describe('expiry job', () => {
    it('flips only the schools that are due, and twice writes one entry', async () => {
      const past = new Date(Date.now() - 60_000);
      const due = await makeSchool({ subscriptionStatus: 'active', subscriptionEndsAt: past });
      const dueTrial = await makeSchool({ subscriptionStatus: 'trialing', subscriptionEndsAt: past });
      const ahead = await makeSchool({ subscriptionStatus: 'active', subscriptionEndsAt: new Date(Date.now() + 3_600_000) });
      const legacy = await makeSchool({ subscriptionStatus: 'trialing', subscriptionEndsAt: null });
      const suspended = await makeSchool({ subscriptionStatus: 'suspended', isActive: false, subscriptionEndsAt: past });

      const [first, second] = await Promise.all([service.expireDueSchools(), service.expireDueSchools()]);
      expect(first + second).toBe(2);
      expect(await service.expireDueSchools()).toBe(0);

      for (const school of [due, dueTrial]) {
        const after = await reload(school.id);
        expect(after).toMatchObject({ subscriptionStatus: 'expired', isActive: false });
        expect(after.subscriptionHistory).toHaveLength(1);
        expect(after.subscriptionHistory[0]).toMatchObject({ action: 'expired', by: null, status: 'expired' });
      }
      expect(await reload(ahead.id)).toMatchObject({ subscriptionStatus: 'active', isActive: true });
      expect(await reload(legacy.id)).toMatchObject({ subscriptionStatus: 'trialing', isActive: true });
      expect(await reload(suspended.id)).toMatchObject({ subscriptionStatus: 'suspended', isActive: false });
      expect((await reload(suspended.id)).subscriptionHistory ?? []).toHaveLength(0);
    });
  });

  // ── 8. List ────────────────────────────────────────────────────────────

  describe('GET /platform/schools', () => {
    it('status=expiring is live schools ending within 30 days', async () => {
      const soon = await makeSchool({ subscriptionStatus: 'active', subscriptionEndsAt: new Date(`${day(10)}T23:59:59.999+03:00`) });
      const edge = await makeSchool({ subscriptionStatus: 'trialing', subscriptionEndsAt: new Date(`${day(30)}T23:59:59.999+03:00`) });
      await makeSchool({ subscriptionStatus: 'active', subscriptionEndsAt: new Date(`${day(31)}T23:59:59.999+03:00`) });
      await makeSchool({ subscriptionStatus: 'active' });
      await makeSchool({ subscriptionStatus: 'suspended', isActive: false, subscriptionEndsAt: new Date(`${day(5)}T23:59:59.999+03:00`) });

      const res = await platform.get('/platform/schools?status=expiring').expect(200);
      expect(res.body.data.items.map((s: any) => s._id).sort()).toEqual([String(soon.id), String(edge.id)].sort());
      expect(res.body.data.total).toBe(2);
      expect(res.body.data.counts.expiring).toBe(2);
      expect(res.body.data.items.find((s: any) => s._id === String(soon.id)).daysLeft).toBe(10);
    });

    it('search escapes regex characters and also matches the owner', async () => {
      const brackets = await makeSchool({ name: 'مدرسة (الأمل)+' });
      await makeSchool({ name: 'مدرسة الأمل' });
      const byOwner = await makeSchool({ name: 'مدرسة أخرى' });

      const literal = await platform.get(`/platform/schools?search=${encodeURIComponent('(الأمل)+')}`).expect(200);
      expect(literal.body.data.items.map((s: any) => s._id)).toEqual([String(brackets.id)]);

      const dotStar = await platform.get(`/platform/schools?search=${encodeURIComponent('.*')}`).expect(200);
      expect(dotStar.body.data.items).toHaveLength(0);

      const owner = await platform.get(`/platform/schools?search=${byOwner.username.toUpperCase()}`).expect(200);
      expect(owner.body.data.items.map((s: any) => s._id)).toEqual([String(byOwner.id)]);
    });

    it('counts and cities ignore the filters, and the list carries nothing private', async () => {
      const pending = await makeSchool({ subscriptionStatus: 'pending', isActive: false, city: 'الرياض', adminNotes: 'سري' });
      await makeSchool({ subscriptionStatus: 'active', city: 'جدة', settings: { timezone: 'Asia/Riyadh' } });
      await makeSchool({ subscriptionStatus: 'rejected', isActive: false });
      await connection.collection('students').insertMany([{ schoolId: pending.id }, { schoolId: pending.id }]);
      await connection.collection('teachers').insertOne({ schoolId: pending.id });

      const all = await platform.get('/platform/schools').expect(200);
      const filtered = await platform.get('/platform/schools?status=pending&city=الرياض').expect(200);

      const expected = { all: 3, pending: 1, trialing: 0, active: 1, expiring: 0, expired: 0, suspended: 0, rejected: 1 };
      expect(all.body.data.counts).toEqual(expected);
      expect(filtered.body.data.counts).toEqual(expected);
      expect(filtered.body.data.cities).toEqual(all.body.data.cities);
      expect([...all.body.data.cities].sort()).toEqual(['الرياض', 'جدة'].sort());

      expect(filtered.body.data).toMatchObject({ total: 1, page: 1, limit: 25 });
      const [item] = filtered.body.data.items;
      expect(item).toMatchObject({
        _id: String(pending.id),
        subscriptionStatus: 'pending',
        daysLeft: null,
        owner: { username: pending.username, fullName: expect.any(String) },
        stats: { students: 2, teachers: 1 },
      });
      for (const key of ['password', 'settings', 'subscriptionHistory', 'adminNotes', 'ownerId']) {
        expect(item).not.toHaveProperty(key);
      }
      expect(JSON.stringify(all.body)).not.toContain('password');
    });

    it('pages, clamps the limit, and sorts by end date with no end date last', async () => {
      const later = await makeSchool({ subscriptionEndsAt: new Date(`${day(20)}T23:59:59.999+03:00`) });
      const none = await makeSchool({ subscriptionEndsAt: null });
      const sooner = await makeSchool({ subscriptionEndsAt: new Date(`${day(5)}T23:59:59.999+03:00`) });

      const sorted = await platform.get('/platform/schools?sort=subscriptionEndsAt').expect(200);
      expect(sorted.body.data.items.map((s: any) => s._id)).toEqual([sooner.id, later.id, none.id].map(String));

      const page2 = await platform.get('/platform/schools?sort=subscriptionEndsAt&limit=1&page=2').expect(200);
      expect(page2.body.data).toMatchObject({ total: 3, page: 2, limit: 1 });
      expect(page2.body.data.items.map((s: any) => s._id)).toEqual([String(later.id)]);

      const clamped = await platform.get('/platform/schools?limit=500').expect(200);
      expect(clamped.body.data.limit).toBe(100);

      await platform.get('/platform/schools?status=nonsense').expect(400);
      await platform.get('/platform/schools?createdFrom=2026-13-01').expect(400);
    });

    it('filters by creation and end dates in Riyadh days', async () => {
      const old = await makeSchool({ createdAt: new Date('2026-01-10T10:00:00.000Z') });
      // 22:30 UTC on 14 Jan is already 15 Jan in Riyadh.
      const lateNight = await makeSchool({ createdAt: new Date('2026-01-14T22:30:00.000Z') });
      const res = await platform.get('/platform/schools?createdFrom=2026-01-15&createdTo=2026-01-15').expect(200);
      expect(res.body.data.items.map((s: any) => s._id)).toEqual([String(lateNight.id)]);
      const res2 = await platform.get('/platform/schools?createdTo=2026-01-14').expect(200);
      expect(res2.body.data.items.map((s: any) => s._id)).toEqual([String(old.id)]);
    });
  });

  // ── 7 (BE-7). The school's own subscription ────────────────────────────

  describe('GET /schools/me/subscription', () => {
    it('answers the owner and the supervisor, not a teacher', async () => {
      const endsAt = day(12);
      const school = await makeSchool({
        subscriptionStatus: 'active',
        subscriptionPlan: 'premium',
        subscriptionEndsAt: new Date(`${endsAt}T23:59:59.999+03:00`),
      });
      const res = await http()
        .get('/schools/me/subscription')
        .set('Authorization', `Bearer ${schoolToken(school.id, 'OWNER')}`)
        .expect(200);
      expect(res.body.data).toEqual({ status: 'active', plan: 'premium', endsAt: storedEnd(endsAt), daysLeft: 12 });

      await http()
        .get('/schools/me/subscription')
        .set('Authorization', `Bearer ${schoolToken(school.id, 'SUPERVISOR')}`)
        .expect(200);
      await http()
        .get('/schools/me/subscription')
        .set('Authorization', `Bearer ${schoolToken(school.id, 'TEACHER')}`)
        .expect(403);
    });

    it('daysLeft is null for a school with no end date', async () => {
      const school = await makeSchool({ subscriptionStatus: 'trialing' });
      const res = await http()
        .get('/schools/me/subscription')
        .set('Authorization', `Bearer ${schoolToken(school.id)}`)
        .expect(200);
      expect(res.body.data).toEqual({ status: 'trialing', plan: 'trial', endsAt: null, daysLeft: null });
    });
  });
});
