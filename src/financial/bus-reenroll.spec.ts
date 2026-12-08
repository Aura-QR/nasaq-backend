import { BadRequestException } from '@nestjs/common';
import * as mongoose from 'mongoose';
import { tenantLocalStorage } from '../tenancy/tenant-storage';
import { BusService } from './bus.service';
import { FinancialRecordService } from './financial-record.service';
import { BusPlanSchema } from './schemas/bus-plan.schema';
import { StudentFinancialRecordSchema } from './schemas/student-financial-record.schema';

/**
 * Re-enrolling in the bus must not wipe what was paid.
 *
 * Unenrolling only switches `bus.enrolled` off. enroll() used to replace the
 * whole bus section with a fresh plan, so the installments and the payments
 * inside them were gone, and the parent's receipt matched nothing.
 *
 * Against a real database, through the service's own enroll / pay / unenroll.
 */
describe('BusService: re-enrolling after a payment', () => {
  const schoolId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId().toString();

  let connection: mongoose.Connection;
  let records: mongoose.Model<any>;
  let plans: mongoose.Model<any>;
  let service: BusService;
  let studentId: string;
  let planA: string;
  let planB: string;

  const as = <T>(fn: () => Promise<T>) =>
    tenantLocalStorage.run({ schoolId: String(schoolId), isAdminContext: false }, fn);

  const busOf = async () => {
    const r: any = await records.collection.findOne({ studentId: new mongoose.Types.ObjectId(studentId) });
    return r.bus;
  };

  const pay200 = () =>
    as(() =>
      service.pay(studentId, { installmentNumber: 1, amount: 200, paidAt: '2026-09-10' } as any, adminId),
    );

  beforeAll(async () => {
    connection = await mongoose
      .createConnection(process.env.TEST_BUS_MONGODB_URI || 'mongodb://localhost:27017/nasaq-bus-reenroll-test', {
        autoIndex: false,
        autoCreate: false,
      })
      .asPromise();
    records = connection.model('StudentFinancialRecord', StudentFinancialRecordSchema);
    plans = connection.model('BusPlan', BusPlanSchema);
    const financialRecordService = Object.create(FinancialRecordService.prototype);
    service = new BusService(records as any, plans as any, financialRecordService);
  });

  beforeEach(async () => {
    await connection.dropDatabase();
    const [a, b] = await as(() =>
      plans.create([
        { name: 'الحي الشمالي', serviceType: 'both', fee: 1000 },
        { name: 'الحي الجنوبي', serviceType: 'pickup', fee: 800 },
      ]),
    );
    planA = String(a._id);
    planB = String(b._id);
    const record = await records.collection.insertOne({
      schoolId,
      studentId: new mongoose.Types.ObjectId(),
      academicYearId: new mongoose.Types.ObjectId(),
      classId: new mongoose.Types.ObjectId(),
      feeConfigId: new mongoose.Types.ObjectId(),
      tuition: { fee: 0, netFee: 0, totalPaid: 0, status: 'unpaid', installments: [] },
      bus: { enrolled: false, serviceType: 'both', fee: 0, totalPaid: 0, status: 'unpaid', installments: [] },
      trips: [],
      additionalFees: [],
    });
    studentId = String((await records.collection.findOne({ _id: record.insertedId }))!.studentId);
  });

  afterAll(async () => {
    await connection.dropDatabase();
    await connection.close();
  });

  it('returns to the same plan with the payments intact', async () => {
    await as(() => service.enroll(studentId, { busPlanId: planA }));
    await pay200();
    await as(() => service.unenroll(studentId));

    const res = await as(() => service.enroll(studentId, { busPlanId: planA }));

    expect(res.message).toBe('تمت إعادة تسجيل الطالب في خدمة الباص');
    const bus = await busOf();
    expect(bus.enrolled).toBe(true);
    expect(String(bus.busPlanId)).toBe(planA);
    expect(bus.totalPaid).toBe(200);
    expect(bus.installments[0].paidAmount).toBe(200);
    expect(bus.installments[0].payments).toHaveLength(1);
    expect(bus.installments[0].payments[0].amount).toBe(200);
  });

  it('refuses another plan once something was paid, and changes nothing', async () => {
    await as(() => service.enroll(studentId, { busPlanId: planA }));
    await pay200();
    await as(() => service.unenroll(studentId));
    const before = await busOf();

    await expect(as(() => service.enroll(studentId, { busPlanId: planB }))).rejects.toThrow(
      new BadRequestException(
        'لا يمكن تسجيل الطالب في خطة باص أخرى بعد سداد دفعة من رسوم الباص — أعد تسجيله في الخطة نفسها',
      ),
    );
    expect(await busOf()).toEqual(before);
  });

  it("keeps what was paid on the student's statement while she is off the bus", async () => {
    const summaryService: any = Object.create(FinancialRecordService.prototype);
    summaryService.recordModel = records;
    const summary = () => as<any>(() => summaryService.getSummary(studentId));

    await as(() => service.enroll(studentId, { busPlanId: planA }));
    await pay200();
    await as(() => service.unenroll(studentId));

    // Paid, then stopped: the 200 shows, with no fee that would read as a subscription.
    expect((await summary()).bus).toEqual({ enrolled: false, totalPaid: 200 });

    // Back on the bus: the full section again, the 200 still in it.
    await as(() => service.enroll(studentId, { busPlanId: planA }));
    const back = (await summary()).bus;
    expect(back.enrolled).toBe(true);
    expect(back.totalPaid).toBe(200);
    expect(back.remaining).toBe(800);
  });

  it('shows nothing paid for a student who never took the bus', async () => {
    const summaryService: any = Object.create(FinancialRecordService.prototype);
    summaryService.recordModel = records;

    const { bus } = await as<any>(() => summaryService.getSummary(studentId));

    expect(bus).toEqual({ enrolled: false, totalPaid: 0 });
  });

  it('enrols afresh in another plan when nothing was paid', async () => {
    await as(() => service.enroll(studentId, { busPlanId: planA }));
    await as(() => service.unenroll(studentId));

    const res = await as(() => service.enroll(studentId, { busPlanId: planB }));

    expect(res.message).toBe('تم تسجيل الطالب في خدمة الباص بنجاح');
    const bus = await busOf();
    expect(bus.enrolled).toBe(true);
    expect(String(bus.busPlanId)).toBe(planB);
    expect(bus.fee).toBe(800);
    expect(bus.totalPaid).toBe(0);
  });
});
