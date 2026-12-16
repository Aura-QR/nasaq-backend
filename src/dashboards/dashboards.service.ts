import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { School } from 'src/platform/schools/schemas/school.schema';
import { expiringFilter } from 'src/platform/schools/school-subscription.util';
import { Student } from 'src/students/schemas/student.schema';
import { Teacher } from 'src/teachers/schemas/teacher.schema';
import { Subject } from '../subjects/schemas/subject.schema';
import { Class } from 'src/classes/schemas/class.schema';
import { AcademicYear } from 'src/academic-years/schemas/academic-year.schema';
import { Attendance } from 'src/attendance/schemas/attendance.schema';
import { Expense } from 'src/expenses/schemas/expense.schema';
import { StudentFinancialRecord } from 'src/financial/schemas/student-financial-record.schema';
import { Enrollment } from 'src/enrollments/schemas/enrollment.schema';
import { TeacherAttendanceService } from 'src/teacher-attendance/teacher-attendance.service';
import { todayAtSchool } from '../common/utils/school-date.util';

@Injectable()
export class DashboardsService {
  private readonly logger = new Logger(DashboardsService.name);

  constructor(
    @InjectModel(School.name) private schoolModel: Model<School>,
    @InjectModel(Student.name) private studentModel: Model<Student>,
    @InjectModel(Teacher.name) private teacherModel: Model<Teacher>,
    @InjectModel(Class.name) private classModel: Model<Class>,
    @InjectModel(Subject.name) private subjectModel: Model<Subject>,
    @InjectModel(AcademicYear.name)
    private academicYearModel: Model<AcademicYear>,
    @InjectModel(Attendance.name) private attendanceModel: Model<Attendance>,
    @InjectModel(Expense.name) private expenseModel: Model<Expense>,
    @InjectModel(StudentFinancialRecord.name)
    private financialRecordModel: Model<StudentFinancialRecord>,
    @InjectModel(Enrollment.name)
    private enrollmentModel: Model<Enrollment>,
    // The teachers' tile — the same snapshot as GET /teacher-attendance/today.
    // Optional so a hand-built service in a unit test still works.
    @Optional() private teacherAttendance?: TeacherAttendanceService,
  ) {}

  /**
   * Today's teacher attendance for the home screen, or null. Never throws:
   * a dashboard must not go blank because one tile could not be read.
   */
  private async getTeachersToday(schoolId?: string) {
    if (!this.teacherAttendance || !schoolId) return null;
    try {
      return await this.teacherAttendance.getTodaySnapshot(undefined, { schoolId });
    } catch (error: any) {
      this.logger.error(`Could not read teachers today: ${error?.message}`);
      return null;
    }
  }

  /**
   * A class belongs to one academic year, so counting every class ever created
   * answers a question nobody asked. A school in its second year saw twenty-two
   * classes on a dashboard that shows eleven on the timetable — the old ones had
   * not gone anywhere, they had just stopped being this year's.
   *
   * Activating a year archives the rest (academic-years.service), so at most one
   * row comes back. A school with no active year has no current classes either,
   * which is what a null here means downstream.
   */
  private async getActiveYear(): Promise<{
    _id: Types.ObjectId;
    name: string;
  } | null> {
    const year = await this.academicYearModel
      .findOne({ status: 'active' })
      .select('_id name')
      .lean()
      .exec();

    return year ? { _id: year._id as Types.ObjectId, name: year.name } : null;
  }

  private async getStudentsForYearFilter(
    academicYearId: Types.ObjectId,
  ): Promise<Record<string, unknown>> {
    const [activeStudentIds, everEnrolledStudentIds] = await Promise.all([
      this.enrollmentModel.distinct('studentId', {
        academicYearId,
        status: 'active',
      }),
      this.enrollmentModel.distinct('studentId'),
    ]);

    return {
      $or: [
        { _id: { $in: activeStudentIds } },
        { _id: { $nin: everEnrolledStudentIds } },
      ],
    };
  }

  async getOwnerDashboard(schoolId: string) {
    const sId = new Types.ObjectId(schoolId);
    const activeYear = await this.getActiveYear();
    const studentYearFilter = activeYear
      ? await this.getStudentsForYearFilter(activeYear._id)
      : null;

    const [
      totalStudents,
      activeStudents,
      totalTeachers,
      totalClasses,
      totalSubjects,
      school,
      expensesAggregate,
      financialRecords,
      todayAttendanceCount,
      teachersToday,
    ] = await Promise.all([
      studentYearFilter
        ? this.studentModel.countDocuments(studentYearFilter)
        : Promise.resolve(0),
      studentYearFilter
        ? this.studentModel.countDocuments({
            ...studentYearFilter,
            isActive: true,
          })
        : Promise.resolve(0),
      this.teacherModel.countDocuments(),
      activeYear
        ? this.classModel.countDocuments({ academicYearId: activeYear._id })
        : Promise.resolve(0),
      // Subjects are not tied to a year — the school teaches them until it
      // stops. The mobile dashboard has a card for this and the payload had
      // no field to fill it, so it read zero on a school with twenty-one.
      this.subjectModel.countDocuments(),
      this.schoolModel.findById(schoolId).setOptions({ skipTenantScope: true }).lean(),
      this.expenseModel.aggregate([
        { $group: { _id: null, totalAmount: { $sum: '$amount' } } },
      ]),
      this.financialRecordModel.find().lean(),
      this.getTodayAttendanceCount(),
      this.getTeachersToday(schoolId),
    ]);

    const totalExpenses = expensesAggregate[0]?.totalAmount || 0;

    let totalTuitionCollected = 0;
    financialRecords.forEach((rec: any) => {
      totalTuitionCollected += rec.tuition?.totalPaid || 0;
      totalTuitionCollected += rec.bus?.totalPaid || 0;
    });

    const netIncome = totalTuitionCollected - totalExpenses;

    return {
      academicYear: activeYear
        ? { id: activeYear._id, name: activeYear.name }
        : null,
      school: {
        id: school?._id,
        name: (school as any)?.name,
        slug: (school as any)?.slug,
        subscriptionStatus: (school as any)?.subscriptionStatus,
        isActive: (school as any)?.isActive,
      },
      counts: {
        students: totalStudents,
        activeStudents,
        teachers: totalTeachers,
        // This year's classes, not every class the school has ever had.
        classes: totalClasses,
        subjects: totalSubjects,
      },
      financialSummary: {
        totalRevenue: totalTuitionCollected,
        totalExpenses,
        netIncome,
      },
      // Student absence rows, as before — existing screens read it.
      attendanceToday: todayAttendanceCount,
      // Teachers: expected, present, late, not in yet / absent, and rates.
      teachersToday,
    };
  }

  async getManagerDashboard(userPermissions: string[], schoolId?: string) {
    const isOwnerOrAll = userPermissions.includes('*');
    // Login emits school.<entity>.read/create/update/delete — never `.manage`.
    // Gating on `.manage` hid every card but students from every manager.
    const canRead = (entity: string) =>
      isOwnerOrAll ||
      userPermissions.includes(`school.${entity}.read`) ||
      userPermissions.includes(`school.${entity}.manage`);
    const activeYear = await this.getActiveYear();
    const result: any = {
      permissions: userPermissions,
      academicYear: activeYear
        ? { id: activeYear._id, name: activeYear.name }
        : null,
      metrics: {},
    };

    if (canRead('students')) {
      const studentYearFilter = activeYear
        ? await this.getStudentsForYearFilter(activeYear._id)
        : null;
      const [totalStudents, activeStudents] = await Promise.all([
        studentYearFilter
          ? this.studentModel.countDocuments(studentYearFilter)
          : Promise.resolve(0),
        studentYearFilter
          ? this.studentModel.countDocuments({
              ...studentYearFilter,
              isActive: true,
            })
          : Promise.resolve(0),
      ]);
      result.metrics.students = { totalStudents, activeStudents };
    }

    if (canRead('teachers')) {
      const totalTeachers = await this.teacherModel.countDocuments();
      result.metrics.teachers = { totalTeachers };
    }

    if (canRead('classes')) {
      const totalClasses = activeYear
        ? await this.classModel.countDocuments({ academicYearId: activeYear._id })
        : 0;
      result.metrics.classes = { totalClasses };
    }

    if (canRead('attendance')) {
      const todayAttendance = await this.getTodayAttendanceCount();
      result.metrics.attendanceToday = todayAttendance;
    }

    if (canRead('teacherAttendance')) {
      result.metrics.teachersToday = await this.getTeachersToday(schoolId);
    }

    if (canRead('financial')) {
      const [expensesAgg, financialRecords] = await Promise.all([
        this.expenseModel.aggregate([
          { $group: { _id: null, totalAmount: { $sum: '$amount' } } },
        ]),
        this.financialRecordModel.find().lean(),
      ]);

      const totalExpenses = expensesAgg[0]?.totalAmount || 0;
      let totalCollected = 0;
      financialRecords.forEach((rec: any) => {
        totalCollected += rec.tuition?.totalPaid || 0;
        totalCollected += rec.bus?.totalPaid || 0;
      });

      result.metrics.financial = {
        totalRevenue: totalCollected,
        totalExpenses,
        netIncome: totalCollected - totalExpenses,
      };
    }

    return result;
  }

  async getSuperAdminDashboard() {
    const [
      totalSchools,
      activeSchools,
      suspendedSchools,
      totalStudents,
      totalTeachers,
      subscriptionsBreakdown,
      pendingRequests,
      expiringSoon,
    ] = await Promise.all([
      this.schoolModel.countDocuments().setOptions({ skipTenantScope: true }),
      this.schoolModel.countDocuments({ isActive: true }).setOptions({ skipTenantScope: true }),
      this.schoolModel.countDocuments({ isActive: false }).setOptions({ skipTenantScope: true }),
      this.studentModel.countDocuments().setOptions({ skipTenantScope: true }),
      this.teacherModel.countDocuments().setOptions({ skipTenantScope: true }),
      this.schoolModel.aggregate([
        { $group: { _id: '$subscriptionStatus', count: { $sum: 1 } } },
      ], { skipTenantScope: true }),
      // Sign-up requests waiting for the platform team.
      this.schoolModel.countDocuments({ subscriptionStatus: 'pending' }).setOptions({ skipTenantScope: true }),
      // Live schools ending within 30 days — the same rule as the list's tab.
      this.schoolModel.countDocuments(expiringFilter()).setOptions({ skipTenantScope: true }),
    ]);

    const subscriptions: Record<string, number> = {};
    subscriptionsBreakdown.forEach((item: any) => {
      subscriptions[item._id || 'unknown'] = item.count;
    });

    return {
      platform: {
        totalSchools,
        activeSchools,
        suspendedSchools,
        totalPlatformStudents: totalStudents,
        totalPlatformTeachers: totalTeachers,
        subscriptions,
        pendingRequests,
        expiringSoon,
      },
    };
  }

  private async getTodayAttendanceCount() {
    const day = new Date(`${todayAtSchool()}T00:00:00.000Z`);
    const nextDay = new Date(day.getTime() + 24 * 60 * 60 * 1000);

    const records = await this.attendanceModel.countDocuments({
      date: { $gte: day, $lt: nextDay },
    });

    return records;
  }
}
