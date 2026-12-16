import * as mongoose from 'mongoose';
import { DashboardsService } from './dashboards.service';
import { SchoolSchema } from 'src/platform/schools/schemas/school.schema';
import { StudentSchema } from 'src/students/schemas/student.schema';
import { TeacherSchema } from 'src/teachers/schemas/teacher.schema';
import { SubjectSchema } from 'src/subjects/schemas/subject.schema';
import { ClassSchema } from 'src/classes/schemas/class.schema';
import { AcademicYearSchema } from 'src/academic-years/schemas/academic-year.schema';
import { AttendanceSchema } from 'src/attendance/schemas/attendance.schema';
import { ExpenseSchema } from 'src/expenses/schemas/expense.schema';
import { StudentFinancialRecordSchema } from 'src/financial/schemas/student-financial-record.schema';
import { EnrollmentSchema } from 'src/enrollments/schemas/enrollment.schema';
import { TenantContextService } from 'src/tenancy/tenant-context.service';
import * as dotenv from 'dotenv';

dotenv.config();

describe('Dashboards Service Integration', () => {
  const contextService = new TenantContextService();
  const schoolIdA = new mongoose.Types.ObjectId().toString();
  const schoolIdB = new mongoose.Types.ObjectId().toString();

  let schoolModel: any;
  let studentModel: any;
  let teacherModel: any;
  let classModel: any;
  let subjectModel: any;
  let academicYearModel: any;
  let attendanceModel: any;
  let expenseModel: any;
  let financialRecordModel: any;
  let enrollmentModel: any;
  let service: DashboardsService;

  beforeAll(async () => {
    const mongoUri = process.env.MONGODB_URI || 'mongodb://localhost:27017/nasaq-test';
    await mongoose.connect(mongoUri);

    try { schoolModel = mongoose.model('TestSchoolDash', SchoolSchema); } catch { schoolModel = mongoose.model('TestSchoolDash'); }
    try { studentModel = mongoose.model('TestStudentDash', StudentSchema); } catch { studentModel = mongoose.model('TestStudentDash'); }
    try { teacherModel = mongoose.model('TestTeacherDash', TeacherSchema); } catch { teacherModel = mongoose.model('TestTeacherDash'); }
    try { classModel = mongoose.model('TestClassDash', ClassSchema); } catch { classModel = mongoose.model('TestClassDash'); }
    try { subjectModel = mongoose.model('TestSubjectDash', SubjectSchema); } catch { subjectModel = mongoose.model('TestSubjectDash'); }
    try { academicYearModel = mongoose.model('TestAcademicYearDash', AcademicYearSchema); } catch { academicYearModel = mongoose.model('TestAcademicYearDash'); }
    try { attendanceModel = mongoose.model('TestAttendanceDash', AttendanceSchema); } catch { attendanceModel = mongoose.model('TestAttendanceDash'); }
    try { expenseModel = mongoose.model('TestExpenseDash', ExpenseSchema); } catch { expenseModel = mongoose.model('TestExpenseDash'); }
    try { financialRecordModel = mongoose.model('TestFinancialRecordDash', StudentFinancialRecordSchema); } catch { financialRecordModel = mongoose.model('TestFinancialRecordDash'); }
    try { enrollmentModel = mongoose.model('TestEnrollmentDash', EnrollmentSchema); } catch { enrollmentModel = mongoose.model('TestEnrollmentDash'); }

    service = new DashboardsService(
      schoolModel,
      studentModel,
      teacherModel,
      classModel,
      subjectModel,
      academicYearModel,
      attendanceModel,
      expenseModel,
      financialRecordModel,
      enrollmentModel,
    );
  });

  afterAll(async () => {
    try {
      await schoolModel.deleteMany({}).setOptions({ skipTenantScope: true });
      await studentModel.deleteMany({}).setOptions({ skipTenantScope: true });
      await teacherModel.deleteMany({}).setOptions({ skipTenantScope: true });
      await classModel.deleteMany({}).setOptions({ skipTenantScope: true });
      await academicYearModel.deleteMany({}).setOptions({ skipTenantScope: true });
      await attendanceModel.deleteMany({}).setOptions({ skipTenantScope: true });
      await expenseModel.deleteMany({}).setOptions({ skipTenantScope: true });
      await financialRecordModel.deleteMany({}).setOptions({ skipTenantScope: true });
      await enrollmentModel.deleteMany({}).setOptions({ skipTenantScope: true });
    } catch {}
    await mongoose.disconnect();
  });

  it('should return isolated Owner dashboard metrics for School A', async () => {
    await contextService.runWithTenant(schoolIdA, false, async () => {
      await academicYearModel.create({
        name: '2026/2027',
        startDate: new Date('2026-08-01'),
        endDate: new Date('2027-06-01'),
        status: 'active',
      });

      await studentModel.create({
        firstName: 'Ali',
        fatherName: 'Ahmed',
        familyName: 'Salem',
        birthDate: new Date(),
        gender: 'male',
        nationality: 'Saudi',
        academicYear: '2026/2027',
        phoneNumber: '0500000000',
        email: 'ali@schoola.com',
        address: 'Riyadh',
        isActive: true,
      });

      const dash = await service.getOwnerDashboard(schoolIdA);
      expect(dash.counts.students).toEqual(1);
    });
  });

  it('adds teachersToday beside attendanceToday, which keeps counting student rows', async () => {
    const snapshot = { date: '2026-10-04', isWorkingDay: true, expected: 20, present: 17 };
    const getTodaySnapshot = jest.fn().mockResolvedValue(snapshot);
    (service as any).teacherAttendance = { getTodaySnapshot };
    try {
      await contextService.runWithTenant(schoolIdA, false, async () => {
        const before = await attendanceModel.countDocuments({});
        const dash: any = await service.getOwnerDashboard(schoolIdA);
        expect(dash.teachersToday).toEqual(snapshot);
        expect(getTodaySnapshot).toHaveBeenCalledWith(undefined, { schoolId: schoolIdA });
        expect(typeof dash.attendanceToday).toBe('number');
        expect(dash.attendanceToday).toBeLessThanOrEqual(before);

        // Managers: only with the teacher-attendance permission.
        const withIt: any = await service.getManagerDashboard(['school.teacherAttendance.read'], schoolIdA);
        expect(withIt.metrics.teachersToday).toEqual(snapshot);
        const without: any = await service.getManagerDashboard(['school.students.read'], schoolIdA);
        expect(without.metrics.teachersToday).toBeUndefined();

        // A failing tile is null, not a blank dashboard.
        getTodaySnapshot.mockRejectedValueOnce(new Error('boom'));
        const failed: any = await service.getOwnerDashboard(schoolIdA);
        expect(failed.teachersToday).toBeNull();
        expect(failed.counts).toBeDefined();
      });
    } finally {
      (service as any).teacherAttendance = undefined;
    }
  });

  it('should dynamically filter Manager dashboard metrics based on permissions', async () => {
    await contextService.runWithTenant(schoolIdA, false, async () => {
      const studentOnlyDash = await service.getManagerDashboard(['school.students.read']);
      expect(studentOnlyDash.metrics.students).toBeDefined();
      expect(studentOnlyDash.metrics.teachers).toBeUndefined();
      expect(studentOnlyDash.metrics.financial).toBeUndefined();
    });
  });

  it('shows a manager every card their read permissions allow, as login actually emits them', async () => {
    await contextService.runWithTenant(schoolIdA, false, async () => {
      // The strings AuthService puts in a default manager's token. There is no
      // `.manage` among them, which is what used to hide every card but students.
      const dash = await service.getManagerDashboard([
        'school.students.read',
        'school.teachers.read',
        'school.classes.read',
        'school.attendance.read',
        'school.financial.read',
      ]);
      expect(Object.keys(dash.metrics).sort()).toEqual(
        ['attendanceToday', 'classes', 'financial', 'students', 'teachers'],
      );

      const noFinance = await service.getManagerDashboard(['school.students.read', 'school.teachers.read']);
      expect(noFinance.metrics.financial).toBeUndefined();
      expect(noFinance.metrics.classes).toBeUndefined();
    });
  });

  it('counts this year\'s classes, not last year\'s as well', async () => {
    await contextService.runWithTenant(schoolIdB, false, async () => {
      const archived = await academicYearModel.create({
        name: '1447',
        startDate: new Date('2025-08-01'),
        endDate: new Date('2026-06-01'),
        status: 'archived',
      });

      const active = await academicYearModel.create({
        name: '1448',
        startDate: new Date('2026-08-01'),
        endDate: new Date('2027-06-01'),
        status: 'active',
      });

      // Two classes carried over from a year nobody is teaching any more,
      // three that the school actually runs today.
      const gradeLevelId = new mongoose.Types.ObjectId();
      for (const [name, yearId] of [
        ['old-a', archived._id],
        ['old-b', archived._id],
        ['now-a', active._id],
        ['now-b', active._id],
        ['now-c', active._id],
      ] as [string, any][]) {
        await classModel.create({
          name,
          gradeLevelId,
          academicYearId: yearId,
          gender: 'male',
          maxCapacity: 30,
        });
      }

      const dash = await service.getOwnerDashboard(schoolIdB);

      expect(dash.counts.classes).toEqual(3);
      expect(dash.academicYear?.name).toEqual('1448');

      // The manager dashboard reads the same number the owner does.
      const managerDash = await service.getManagerDashboard(['school.classes.read']);
      expect(managerDash.metrics.classes.totalClasses).toEqual(3);
    });
  });

  it('reports no classes rather than every class when no year is active', async () => {
    const schoolIdC = new mongoose.Types.ObjectId().toString();

    await contextService.runWithTenant(schoolIdC, false, async () => {
      const orphanYear = await academicYearModel.create({
        name: 'archived-only',
        startDate: new Date('2025-08-01'),
        endDate: new Date('2026-06-01'),
        status: 'archived',
      });

      await classModel.create({
        name: 'stranded',
        gradeLevelId: new mongoose.Types.ObjectId(),
        academicYearId: orphanYear._id,
        gender: 'female',
        maxCapacity: 30,
      });

      const dash = await service.getOwnerDashboard(schoolIdC);

      expect(dash.counts.classes).toEqual(0);
      expect(dash.academicYear).toBeNull();
    });

    await classModel.deleteMany({ name: 'stranded' }).setOptions({ skipTenantScope: true });
    await academicYearModel.deleteMany({ name: 'archived-only' }).setOptions({ skipTenantScope: true });
  });

  it('counts the same active-year and unplaced students shown by the student list', async () => {
    const schoolIdD = new mongoose.Types.ObjectId().toString();

    await contextService.runWithTenant(schoolIdD, false, async () => {
      const previousYear = await academicYearModel.create({
        name: '2025/2026',
        startDate: new Date('2025-08-01'),
        endDate: new Date('2026-06-01'),
        status: 'archived',
      });
      const activeYear = await academicYearModel.create({
        name: '2026/2027',
        startDate: new Date('2026-08-01'),
        endDate: new Date('2027-06-01'),
        status: 'active',
      });
      const gradeLevelId = new mongoose.Types.ObjectId();
      const previousClass = await classModel.create({
        name: 'previous-student-class',
        gradeLevelId,
        academicYearId: previousYear._id,
        gender: 'male',
        maxCapacity: 30,
      });
      const currentClass = await classModel.create({
        name: 'current-student-class',
        gradeLevelId,
        academicYearId: activeYear._id,
        gender: 'male',
        maxCapacity: 30,
      });

      const makeStudent = (firstName: string, isActive = true) =>
        studentModel.create({
          firstName,
          fatherName: 'Dashboard',
          familyName: 'Test',
          birthDate: new Date('2015-01-01'),
          gender: 'male',
          phoneNumber: `050-${firstName}`,
          email: `${firstName.toLowerCase()}@dashboard.test`,
          address: 'Riyadh',
          isActive,
        });

      const current = await makeStudent('Current');
      const previous = await makeStudent('Previous');
      const withdrawn = await makeStudent('Withdrawn');
      await makeStudent('Unplaced', false);

      await enrollmentModel.create([
        {
          studentId: current._id,
          classId: currentClass._id,
          academicYearId: activeYear._id,
          status: 'active',
        },
        {
          studentId: previous._id,
          classId: previousClass._id,
          academicYearId: previousYear._id,
          status: 'active',
        },
        {
          studentId: withdrawn._id,
          classId: currentClass._id,
          academicYearId: activeYear._id,
          status: 'withdrawn',
        },
      ]);

      const dash = await service.getOwnerDashboard(schoolIdD);

      expect(dash.counts.students).toEqual(2);
      expect(dash.counts.activeStudents).toEqual(1);
      expect(dash.academicYear?.name).toEqual('2026/2027');
    });
  });

  it('should return Super Admin cross-tenant aggregate platform stats', async () => {
    const superAdminDash = await service.getSuperAdminDashboard();
    expect(superAdminDash.platform.totalSchools).toBeGreaterThanOrEqual(0);
  });

  it('counts pending sign-up requests and live schools ending within 30 days', async () => {
    const day = 86_400_000;
    const base = { email: 'x@example.invalid', settings: {} };
    const created = await schoolModel.create([
      { ...base, name: 'p1', slug: 'dash-pending-1', subscriptionStatus: 'pending', isActive: false },
      { ...base, name: 'p2', slug: 'dash-pending-2', subscriptionStatus: 'pending', isActive: false },
      { ...base, name: 's', slug: 'dash-soon', subscriptionStatus: 'active', subscriptionEndsAt: new Date(Date.now() + 5 * day) },
      { ...base, name: 'l', slug: 'dash-later', subscriptionStatus: 'active', subscriptionEndsAt: new Date(Date.now() + 60 * day) },
      { ...base, name: 'o', slug: 'dash-off', subscriptionStatus: 'suspended', isActive: false, subscriptionEndsAt: new Date(Date.now() + 5 * day) },
    ]);
    try {
      const { platform } = await service.getSuperAdminDashboard();
      expect(platform.pendingRequests).toBe(2);
      expect(platform.expiringSoon).toBe(1);
    } finally {
      await schoolModel
        .deleteMany({ _id: { $in: created.map((s: any) => s._id) } })
        .setOptions({ skipTenantScope: true });
    }
  });
});
