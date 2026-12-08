import { BadRequestException } from '@nestjs/common';
import * as mongoose from 'mongoose';
import { AcademicYearSchema } from '../academic-years/schemas/academic-year.schema';
import { ClassSchema } from '../classes/schemas/class.schema';
import { StudentSchema } from '../students/schemas/student.schema';
import { TermSchema } from '../terms/schemas/term.schema';
import { tenantLocalStorage } from '../tenancy/tenant-storage';
import { AdditionalFeeService } from './additional-fee.service';
import { AdditionalFeeSchema, AdditionalFeeTarget } from './schemas/additional-fee.schema';
import { StudentFinancialRecordSchema } from './schemas/student-financial-record.schema';

/**
 * Additional fees against a real database: the guards are queries on array
 * elements ($elemMatch, $pull with a condition), which a mock would only echo.
 *
 * Its own database, and no autoIndex: suites share a process, and a background
 * index build landing on a freshly cleared collection is how other specs flake.
 */
describe('AdditionalFeeService', () => {
  const schoolId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId().toString();

  let connection: mongoose.Connection;
  let fees: mongoose.Model<any>;
  let records: mongoose.Model<any>;
  let students: mongoose.Model<any>;
  let classes: mongoose.Model<any>;
  let years: mongoose.Model<any>;
  let terms: mongoose.Model<any>;
  let service: AdditionalFeeService;

  const as = <T>(fn: () => Promise<T>) =>
    tenantLocalStorage.run({ schoolId: String(schoolId), isAdminContext: false }, fn);

  const lastYear = new mongoose.Types.ObjectId();
  const thisYear = new mongoose.Types.ObjectId();

  /** A student's record for a year, with whatever additional-fee entries it carries. */
  const recordFor = (studentId: mongoose.Types.ObjectId, academicYearId: mongoose.Types.ObjectId, additionalFees: any[] = []) =>
    records.collection.insertOne({
      schoolId,
      studentId,
      academicYearId,
      classId: new mongoose.Types.ObjectId(),
      feeConfigId: new mongoose.Types.ObjectId(),
      tuition: { fee: 0, netFee: 0, totalPaid: 0, status: 'unpaid', installments: [] },
      bus: { enrolled: false, installments: [] },
      trips: [],
      additionalFees,
    });

  const entry = (feeId: mongoose.Types.ObjectId, paidAmount: number, payments: any[] = []) => ({
    _id: new mongoose.Types.ObjectId(),
    additionalFeeId: feeId,
    name: 'رسوم الكتب',
    amount: 500,
    status: paidAmount >= 500 ? 'paid' : 'unpaid',
    paidAmount,
    payments,
  });

  const payment = (amount: number, extra: any = {}) => ({
    amount,
    paidAt: new Date(),
    recordedBy: new mongoose.Types.ObjectId(),
    recordedAt: new Date(),
    type: 'payment',
    ...extra,
  });

  const entriesOf = async (feeId: unknown) => {
    const all = await records.collection.find({ schoolId }).toArray();
    return all.flatMap((r: any) =>
      (r.additionalFees ?? [])
        .filter((f: any) => String(f.additionalFeeId) === String(feeId))
        .map((f: any) => ({ ...f, studentId: r.studentId, academicYearId: r.academicYearId })),
    );
  };

  beforeAll(async () => {
    connection = await mongoose
      .createConnection(process.env.TEST_ADDITIONAL_FEE_MONGODB_URI || 'mongodb://localhost:27017/nasaq-additional-fee-test', {
        autoIndex: false,
        autoCreate: false,
      })
      .asPromise();
    fees = connection.model('AdditionalFee', AdditionalFeeSchema);
    records = connection.model('StudentFinancialRecord', StudentFinancialRecordSchema);
    students = connection.model('Student', StudentSchema);
    classes = connection.model('Class', ClassSchema);
    years = connection.model('AcademicYear', AcademicYearSchema);
    terms = connection.model('Term', TermSchema);
    service = new AdditionalFeeService(fees as any, records as any, students as any, classes as any);
  });

  beforeEach(async () => {
    await connection.dropDatabase();
  });

  afterAll(async () => {
    await connection.dropDatabase();
    await connection.close();
  });

  describe('delete', () => {
    const seedFee = async () => {
      const feeId = new mongoose.Types.ObjectId();
      await fees.collection.insertOne({
        _id: feeId,
        schoolId,
        name: 'رسوم الكتب',
        amount: 500,
        targetType: 'class',
        createdBy: new mongoose.Types.ObjectId(),
      });
      return feeId;
    };

    it('refuses while a student has paid on it, and changes nothing', async () => {
      const feeId = await seedFee();
      await recordFor(new mongoose.Types.ObjectId(), thisYear, [entry(feeId, 300, [payment(300)])]);
      await recordFor(new mongoose.Types.ObjectId(), thisYear, [entry(feeId, 0)]);

      await expect(as(() => service.delete(String(feeId)))).rejects.toThrow(
        new BadRequestException('لا يمكن حذف رسوم سُدِّد منها مبلغ — ألغِ الدفعات أولًا'),
      );

      expect(await fees.collection.countDocuments({ _id: feeId })).toBe(1);
      const left = await entriesOf(feeId);
      expect(left).toHaveLength(2);
      const paid = left.find((e: any) => e.paidAmount === 300);
      expect(paid.payments).toHaveLength(1);
    });

    it('deletes the fee and every entry when nobody has paid', async () => {
      const feeId = await seedFee();
      const other = new mongoose.Types.ObjectId();
      await recordFor(new mongoose.Types.ObjectId(), thisYear, [entry(feeId, 0), entry(other, 0)]);
      await recordFor(new mongoose.Types.ObjectId(), thisYear, [entry(feeId, 0)]);

      await as(() => service.delete(String(feeId)));

      expect(await fees.collection.countDocuments({ _id: feeId })).toBe(0);
      expect(await entriesOf(feeId)).toHaveLength(0);
      expect(await entriesOf(other)).toHaveLength(1);
    });

    it('allows it when the only payment was voided', async () => {
      const feeId = await seedFee();
      const voided = payment(300, { voidedAt: new Date(), voidedBy: new mongoose.Types.ObjectId(), voidReason: 'خطأ' });
      await recordFor(new mongoose.Types.ObjectId(), thisYear, [entry(feeId, 0, [voided])]);

      await as(() => service.delete(String(feeId)));

      expect(await fees.collection.countDocuments({ _id: feeId })).toBe(0);
      expect(await entriesOf(feeId)).toHaveLength(0);
    });
  });

  describe('create', () => {
    const classId = new mongoose.Types.ObjectId();

    /** Last year archived, this year active; a class of this year. */
    const seedYears = async ({ active = true } = {}) => {
      await years.collection.insertMany([
        { _id: lastYear, schoolId, name: '1447', status: 'archived' },
        { _id: thisYear, schoolId, name: '1448', status: active ? 'active' : 'archived' },
      ]);
      await classes.collection.insertOne({ _id: classId, schoolId, name: '3/1', academicYearId: thisYear });
    };

    const student = async () => {
      const _id = new mongoose.Types.ObjectId();
      await students.collection.insertOne({ _id, schoolId, name: 'سارة', classId });
      return _id;
    };

    const create = (dto: any) =>
      as(() => service.create({ name: 'رسوم الرحلة', amount: 100, ...dto }, adminId));

    it('puts a class fee on the class year only, not on last year', async () => {
      await seedYears();
      const sara = await student();
      await recordFor(sara, lastYear);
      await recordFor(sara, thisYear);

      const res = await create({ targetType: AdditionalFeeTarget.CLASS, targetId: String(classId) });

      const got = await entriesOf(res.data._id);
      expect(got.map((e: any) => String(e.academicYearId))).toEqual([String(thisYear)]);
      expect(String(res.data.academicYearId)).toBe(String(thisYear));
    });

    it('puts a student fee on the current year only', async () => {
      await seedYears();
      const sara = await student();
      await recordFor(sara, lastYear);
      await recordFor(sara, thisYear);

      const res = await create({ targetType: AdditionalFeeTarget.STUDENT, targetId: String(sara) });

      const got = await entriesOf(res.data._id);
      expect(got.map((e: any) => String(e.academicYearId))).toEqual([String(thisYear)]);
    });

    it('counts the records it changed in the message', async () => {
      await seedYears();
      const [a, b, c] = [await student(), await student(), await student()];
      await recordFor(a, thisYear);
      await recordFor(b, thisYear);
      await recordFor(c, lastYear); // no record this year

      const res = await create({ targetType: AdditionalFeeTarget.CLASS, targetId: String(classId) });

      expect(await entriesOf(res.data._id)).toHaveLength(2);
      expect(res.message).toBe('تم إنشاء الرسوم الإضافية وإضافتها لـ 2 طالب');
    });

    it('refuses, and keeps no fee, when nobody has a record in that year', async () => {
      await seedYears();
      const sara = await student();
      await recordFor(sara, lastYear);

      await expect(
        create({ targetType: AdditionalFeeTarget.CLASS, targetId: String(classId) }),
      ).rejects.toThrow(new BadRequestException('لا يوجد طلاب لهم سجل مالي في هذا العام الدراسي'));
      expect(await fees.collection.countDocuments({})).toBe(0);
      const [left]: any[] = await records.collection.find({ studentId: sara }).toArray();
      expect(left.additionalFees).toEqual([]);
    });

    it('refuses a school-wide fee when there is no current year', async () => {
      await seedYears({ active: false });
      const sara = await student();
      await recordFor(sara, thisYear);

      await expect(create({ targetType: AdditionalFeeTarget.SCHOOL })).rejects.toThrow(
        new BadRequestException('لا يوجد عام دراسي حالي'),
      );
      expect(await fees.collection.countDocuments({})).toBe(0);
    });
  });
});
