/// <reference types="jest" />
import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  Injectable,
  ValidationPipe,
} from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import request = require('supertest');
import { RolesGuard } from '../auth/guards/roles.guard';
import { GlobalExceptionFilter } from '../filters/http-exception.filter';
import { TenantContextInterceptor } from '../tenancy/tenant-context.interceptor';
import { tenantLocalStorage } from '../tenancy/tenant-storage';
import { NotificationsService } from '../notifications/notifications.service';
import { Student, StudentSchema } from '../students/schemas/student.schema';
import { Class, ClassSchema } from '../classes/schemas/class.schema';
import { Lecture, LectureSchema } from '../lectures/schemas/lecture.schema';
import { Term, TermSchema } from '../terms/schemas/term.schema';
import { Admin, AdminSchema } from '../admin/schemas/admin.schema';
import { Substitution, SubstitutionSchema } from '../duty/schemas/substitution.schema';
import { DailyTracking, DailyTrackingSchema } from '../daily-tracking/schemas/daily-tracking.schema';
import { Teacher, TeacherSchema } from '../teachers/schemas/teacher.schema';
import { Subject, SubjectSchema } from '../subjects/schemas/subject.schema';
import { SubjectOffering, SubjectOfferingSchema } from '../subject-offerings/schemas/subject-offering.schema';
import { DailyTrackingService } from '../daily-tracking/daily-tracking.service';
import { AttendanceController } from './attendance.controller';
import { AttendanceService } from './attendance.service';
import { EarlyLeaveService, riyadhClock } from './early-leave.service';
import { onLeaveRows, trackingRowKey } from './early-leave.util';
import { Attendance, AttendanceSchema } from './schemas/attendance.schema';
import { StudentEarlyLeave, StudentEarlyLeaveSchema } from './schemas/student-early-leave.schema';

const URI = (process.env.MONGODB_URI || 'mongodb://localhost:27017/nasaq-test').replace(
  /\/([^/?]+)(\?.*)?$/,
  (_m, db, query = '') => `/${db}-early-leave${query}`,
);

/** Stands in for JwtAuthGuard: whoever the test says is signed in. */
@Injectable()
class FakeAuthGuard implements CanActivate {
  static user: any = null;
  canActivate(context: ExecutionContext) {
    context.switchToHttp().getRequest().user = FakeAuthGuard.user;
    return true;
  }
}

/**
 * «استئذان طالب»: a student who left school early is not absent. No
 * attendance row, no notice asking her family why, and the periods from the
 * one she left on are kept as "not in the lesson".
 */
describe('student early leave (استئذان)', () => {
  let moduleRef: TestingModule;
  let app: INestApplication;
  let conn: Connection;
  let tracking: DailyTrackingService;
  let attendance: AttendanceService;
  const m: Record<string, any> = {};
  const notify = jest.fn().mockResolvedValue(undefined);

  const schoolId = new Types.ObjectId();
  const termId = new Types.ObjectId();
  const classId = new Types.ObjectId();
  const teacherId = new Types.ObjectId();
  const sara = new Types.ObjectId();
  const noura = new Types.ObjectId();
  const period3 = new Types.ObjectId();
  const period5 = new Types.ObjectId();
  const DATE = '2026-10-04';
  const DAY = new Date(`${DATE}T00:00:00.000Z`);

  const owner = { role: 'OWNER', userId: String(new Types.ObjectId()), schoolId: String(schoolId), name: 'المديرة' };
  const teacher = { role: 'TEACHER', userId: String(teacherId), schoolId: String(schoolId) };
  const student = { role: 'STUDENT', userId: String(sara), schoolId: String(schoolId) };

  const asSchool = <T>(fn: () => Promise<T>) =>
    tenantLocalStorage.run({ schoolId: String(schoolId), isAdminContext: false }, fn);
  const as = (user: any) => {
    FakeAuthGuard.user = user;
    return request(app.getHttpServer());
  };
  const leave = (body: Record<string, any> = {}) =>
    as(owner)
      .post('/attendance/early-leaves')
      .send({ studentId: String(sara), date: DATE, fromSlot: 4, reason: 'موعد طبي', ...body });

  beforeAll(async () => {
    const models = [
      [Attendance.name, AttendanceSchema], [StudentEarlyLeave.name, StudentEarlyLeaveSchema],
      [Student.name, StudentSchema], [Class.name, ClassSchema], [Lecture.name, LectureSchema],
      [Term.name, TermSchema], [Admin.name, AdminSchema], [Substitution.name, SubstitutionSchema],
      [DailyTracking.name, DailyTrackingSchema],
      // Populated by the lecture sheet.
      [Teacher.name, TeacherSchema], [Subject.name, SubjectSchema],
      [SubjectOffering.name, SubjectOfferingSchema],
    ] as const;
    moduleRef = await Test.createTestingModule({
      imports: [
        // No autoIndex: the background build of students' unique
        // { schoolId, email } index raced the email-less fixtures and failed
        // this suite under load. The one index it needs is synced below.
        MongooseModule.forRoot(URI, { autoIndex: false }),
        MongooseModule.forFeature(models.map(([name, schema]) => ({ name, schema }))),
      ],
      controllers: [AttendanceController],
      providers: [
        AttendanceService,
        EarlyLeaveService,
        DailyTrackingService,
        { provide: NotificationsService, useValue: { notify } },
        { provide: APP_GUARD, useClass: FakeAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_INTERCEPTOR, useClass: TenantContextInterceptor },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    conn = moduleRef.get(getConnectionToken());
    for (const [name] of models) m[name] = conn.models[name];
    await m.StudentEarlyLeave.syncIndexes();
    tracking = moduleRef.get(DailyTrackingService);
    attendance = moduleRef.get(AttendanceService);
  });

  afterAll(async () => {
    await conn?.dropDatabase();
    await app?.close();
  });

  beforeEach(async () => {
    notify.mockClear();
    for (const model of Object.values(m)) await model.collection.deleteMany({});
    await m.Term.collection.insertOne({
      _id: termId, name: 'الأولى', status: 'active',
      startDate: new Date('2026-08-30'), endDate: new Date('2026-12-31'), schoolId,
    });
    await m.Class.collection.insertOne({ _id: classId, name: 'م1/أ', gender: 'female', isActive: true, schoolId });
    await m.Student.collection.insertMany([
      { _id: sara, name: 'سارة', classId, isActive: true, schoolId },
      { _id: noura, name: 'نورة', classId, isActive: true, schoolId },
    ]);
    await m.Lecture.collection.insertMany([
      { _id: period3, teacherId, classId, termId, dayOfWeek: 'sunday', slot: 3, schoolId },
      { _id: period5, teacherId, classId, termId, dayOfWeek: 'sunday', slot: 5, schoolId },
    ]);
  });

  const saveSheet = (lectureId: Types.ObjectId, saraRow: Record<string, any>) =>
    asSchool(() =>
      tracking.bulkUpsert(
        {
          lectureId: String(lectureId),
          date: DATE,
          records: [
            { studentId: String(sara), ...saraRow },
            { studentId: String(noura), absent: false },
          ],
        } as any,
        teacher,
      ),
    );
  const trackingRow = (lectureId: Types.ObjectId, studentId = sara) =>
    m.DailyTracking.collection.findOne({ lectureId, studentId, date: DAY });

  it('1. the period-5 sheet after a leave from period 4: no absence, onLeave, ticks off', async () => {
    await leave().expect(201);

    const res: any = await saveSheet(period5, { absent: true });

    expect(await m.Attendance.collection.countDocuments({})).toBe(0);
    expect(res.data.onLeave).toEqual([String(sara)]);
    expect(res.data.attendance).toEqual({ created: 0, lifted: 0, failed: 0 });
    expect(await trackingRow(period5)).toMatchObject({
      participation: false, homework: false, quiz: null, quizScore: null,
    });
    // Even ticked by mistake, a period she had already left is not hers.
    await saveSheet(period5, { absent: false, participation: true, homework: true, quiz: true });
    expect(await trackingRow(period5)).toMatchObject({ participation: false, homework: false, quiz: null });
    expect((await trackingRow(period5, noura))?.participation).toBe(true);
  });

  it('2. the period-3 sheet, before she left, saves her normally', async () => {
    await leave().expect(201);

    const res: any = await saveSheet(period3, { absent: false, participation: true, homework: true, quiz: true });

    expect(res.data.onLeave).toEqual([]);
    expect(await trackingRow(period3)).toMatchObject({ participation: true, homework: true, quiz: true });
    expect(await m.Attendance.collection.countDocuments({})).toBe(0);
  });

  it('3. an absence already recorded: 409 without liftAbsence; with it the absence goes and the leave is saved', async () => {
    const createdAt = new Date('2026-10-04T05:10:00.000Z');
    await m.Attendance.collection.insertOne({
      studentId: sara, classId, date: DAY, name: 'سارة', excuseStatus: null, createdAt, schoolId,
    });

    const refused = await leave().expect(409);
    expect(refused.body.message).toBe('الطالب مسجّل غائبًا اليوم. تسجيل الاستئذان يلغي هذا الغياب.');
    expect(refused.body.data.absence.createdAt).toBe(createdAt.toISOString());
    expect(await m.Attendance.collection.countDocuments({})).toBe(1);
    expect(await m.StudentEarlyLeave.collection.countDocuments({})).toBe(0);

    await leave({ liftAbsence: true }).expect(201);
    expect(await m.Attendance.collection.countDocuments({})).toBe(0);
    expect(await m.StudentEarlyLeave.collection.countDocuments({ studentId: sara, date: DAY })).toBe(1);
  });

  it('4. an absence the family sent an excuse for: 400, and nothing is deleted', async () => {
    await m.Attendance.collection.insertOne({
      studentId: sara, classId, date: DAY, name: 'سارة', excuse: 'مريضة', excuseStatus: 'pending', schoolId,
    });

    const res = await leave({ liftAbsence: true }).expect(400);

    expect(res.body.message).toBe('لولي الأمر عذر مسجّل على غياب اليوم؛ راجعه من «أعذار الغياب» أولًا');
    expect(await m.Attendance.collection.countDocuments({ excuse: 'مريضة' })).toBe(1);
    expect(await m.StudentEarlyLeave.collection.countDocuments({})).toBe(0);
  });

  it('5. recording her absent directly is refused while she is on leave', async () => {
    await leave({ fromSlot: 5 }).expect(201);

    const res = await as(owner)
      .post('/attendance')
      .send({ studentId: String(sara), classId: String(classId), date: DATE })
      .expect(400);

    expect(res.body.message).toBe('الطالب مستأذن اليوم من الحصة 5، ولا يُسجَّل له غياب');
    expect(await m.Attendance.collection.countDocuments({})).toBe(0);
  });

  it('6. a teacher cannot record a leave', async () => {
    await as(teacher)
      .post('/attendance/early-leaves')
      .send({ studentId: String(sara), date: DATE, fromSlot: 4, reason: 'موعد طبي' })
      .expect(403);
    expect(await m.StudentEarlyLeave.collection.countDocuments({})).toBe(0);
  });

  it('7. a second leave the same day is refused', async () => {
    await leave().expect(201);
    const res = await leave({ fromSlot: 6 }).expect(400);
    expect(res.body.message).toBe('سُجّل استئذان لهذا الطالب اليوم');
    expect(await m.StudentEarlyLeave.collection.countDocuments({})).toBe(1);
  });

  it('8. deleting the leave does not bring back the absence it lifted', async () => {
    await m.Attendance.collection.insertOne({ studentId: sara, classId, date: DAY, excuseStatus: null, schoolId });
    const created = await leave({ liftAbsence: true }).expect(201);

    await as(owner).delete(`/attendance/early-leaves/${created.body.data._id}`).expect(200);

    expect(await m.StudentEarlyLeave.collection.countDocuments({})).toBe(0);
    expect(await m.Attendance.collection.countDocuments({})).toBe(0);
    await as(owner).delete(`/attendance/early-leaves/${created.body.data._id}`).expect(404);
  });

  it('9. the student is told; the family gets no absence notice', async () => {
    const res = await leave({ fromSlot: 4, reason: 'موعد طبي' }).expect(201);
    await saveSheet(period5, { absent: true });

    const types = notify.mock.calls.map(([n]) => n.type);
    expect(types).toEqual(['student_early_leave']);
    const [n] = notify.mock.calls[0];
    expect(String(n.recipientId)).toBe(String(sara));
    expect(n.title).toBe('تم تسجيل استئذانك');
    const time = riyadhClock(new Date(res.body.data.leftAt));
    expect(time).toMatch(/^[٠-٩]{2}:[٠-٩]{2}$/);
    expect(n.body).toBe(`سُجّل استئذانك اليوم من الحصة 4 (${time}) — موعد طبي.`);
    expect(n.data).toEqual({ earlyLeaveId: res.body.data._id, date: DATE });
  });

  // ─────────────────────────────── beyond the nine: the readers

  it('the lecture sheet carries earlyLeave and leaves `absent` alone', async () => {
    await leave({ fromSlot: 5, pickedUpBy: 'والدها' }).expect(201);

    const sheet: any = await asSchool(() => attendance.getLectureSheet(String(period5), DATE, owner));
    const rows = new Map(sheet.data.students.map((s: any) => [String(s._id), s]));

    expect(rows.get(String(sara))).toMatchObject({
      absent: false,
      earlyLeave: { fromSlot: 5, reason: 'موعد طبي' },
    });
    expect((rows.get(String(sara)) as any).earlyLeave.leftAt).toBeInstanceOf(Date);
    expect((rows.get(String(noura)) as any).earlyLeave).toBeNull();
  });

  it('the day list, and the student\'s own list', async () => {
    await leave({ pickedUpBy: 'والدها' }).expect(201);

    const list = await as(owner).get(`/attendance/early-leaves?date=${DATE}&classId=${classId}`).expect(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({
      studentName: 'سارة', className: 'م1/أ', fromSlot: 4, reason: 'موعد طبي',
      pickedUpBy: 'والدها', recordedByName: 'المديرة',
    });

    const mine = await as(student).get('/attendance/early-leaves/me').expect(200);
    expect(mine.body.data).toEqual([expect.objectContaining({ date: DATE, fromSlot: 4, reason: 'موعد طبي' })]);
    await as(teacher).get('/attendance/early-leaves/me').expect(403);
  });

  it('the summary counts a leave period apart: not present, not absent, out of the rates', async () => {
    await leave().expect(201);
    await saveSheet(period3, { absent: false, participation: true, homework: true });
    await saveSheet(period5, { absent: true });

    const res: any = await asSchool(() =>
      tracking.summary({ classId: String(classId), startDate: DATE, endDate: DATE } as any, owner),
    );
    const row = res.data.students.find((s: any) => String(s.studentId) === String(sara));

    expect(row).toMatchObject({
      totalLectures: 2,
      presentCount: 1,
      onLeaveCount: 1,
      absentCount: 0,
      participationRate: 100,
      homeworkRate: 100,
      absentDays: 0,
    });
  });

  it('onLeaveRows marks only the periods at or after fromSlot (the register uses it)', async () => {
    await leave({ fromSlot: 5 }).expect(201);
    const rows = [
      { studentId: sara, lectureId: period3, date: DAY },
      { studentId: sara, lectureId: period5, date: DAY },
      { studentId: noura, lectureId: period5, date: DAY },
    ];

    const keys = await asSchool(() => onLeaveRows(m.StudentEarlyLeave, m.Lecture, rows));

    expect([...keys]).toEqual([trackingRowKey(rows[1])]);
  });
});
