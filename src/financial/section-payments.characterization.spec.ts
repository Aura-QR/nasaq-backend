import { BadRequestException } from '@nestjs/common';
import * as mongoose from 'mongoose';
import { BusService } from './bus.service';
import { FeeStatus, PaymentStatus } from './enums/payment-status.enum';
import { FinancialRecordService } from './financial-record.service';
import { TripService } from './trip.service';

type SectionKind = 'tuition' | 'bus' | 'trip';

interface StubInstallment {
  installmentNumber: number;
  amount: number;
  dueDate: Date;
  status: PaymentStatus;
  paidAmount: number;
  payments: Record<string, unknown>[];
}

interface StubSection {
  enrolled?: boolean;
  _id?: { toString(): string };
  fee: number;
  netFee: number;
  grossFee?: number;
  discount?: unknown;
  status: FeeStatus;
  totalPaid: number;
  installments: StubInstallment[];
}

/**
 * Pins the duplicated record-lookup, payment, refund, and payment-presence
 * rules across BusService, TripService, and FinancialRecordService before
 * extracting them into one shared helper (BE-4 follow-up).
 */
describe('Section payment & record-lookup compatibility', () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const academicYearId = new mongoose.Types.ObjectId().toString();
  const tripId = new mongoose.Types.ObjectId().toString();
  const adminId = new mongoose.Types.ObjectId().toString();
  const now = new Date('2026-10-01T09:00:00.000Z');

  beforeEach(() => jest.useFakeTimers().setSystemTime(now));
  afterEach(() => jest.useRealTimers());

  const makeInstallments = (overrides: Partial<StubInstallment>[] = []): StubInstallment[] => {
    const defaults: StubInstallment[] = [
      {
        installmentNumber: 1,
        amount: 500,
        dueDate: new Date('2026-09-01T00:00:00.000Z'),
        status: PaymentStatus.PENDING,
        paidAmount: 0,
        payments: [],
      },
      {
        installmentNumber: 2,
        amount: 500,
        dueDate: new Date('2026-10-01T00:00:00.000Z'),
        status: PaymentStatus.PENDING,
        paidAmount: 0,
        payments: [],
      },
    ];
    return defaults.map((base, idx) => ({ ...base, ...(overrides[idx] ?? {}) }));
  };

  const build = (
    kind: SectionKind,
    options: {
      missingRecord?: boolean;
      busEnrolled?: boolean;
      missingTrip?: boolean;
      installments?: Partial<StubInstallment>[];
      totalPaid?: number;
      status?: FeeStatus;
    } = {},
  ) => {
    const installments = makeInstallments(options.installments);
    const totalPaid =
      options.totalPaid ?? installments.reduce((sum, inst) => sum + inst.paidAmount, 0);
    const section: StubSection = {
      enrolled: options.busEnrolled ?? true,
      _id: { toString: () => tripId },
      fee: 1000,
      netFee: 1000,
      grossFee: 1000,
      discount: null,
      status: options.status ?? FeeStatus.UNPAID,
      totalPaid,
      installments,
    };

    const record = options.missingRecord
      ? null
      : {
          studentId: new mongoose.Types.ObjectId(studentId),
          academicYearId: new mongoose.Types.ObjectId(academicYearId),
          installmentPlanId: null as mongoose.Types.ObjectId | null,
          tuition: section,
          bus: section,
          trips: options.missingTrip ? [] : [section],
          markModified: jest.fn(),
          save: jest.fn().mockResolvedValue(undefined),
        };

    let capturedQuery: Record<string, unknown> | undefined;
    const recordModel = {
      findOne: jest.fn((query: Record<string, unknown>) => {
        capturedQuery = query;
        return { sort: () => ({ exec: async () => record }) };
      }),
    };

    const financialRecordService = new FinancialRecordService(
      recordModel as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const busService = new BusService(
      recordModel as never,
      {} as never,
      financialRecordService,
    );
    const tripService = new TripService(
      recordModel as never,
      {} as never,
      financialRecordService,
    );

    const pay = (
      dto: {
        installmentNumber: number;
        amount: number;
        paidAt: string;
        notes?: string;
        academicYearId?: string;
      },
      sid = studentId,
    ) => {
      if (kind === 'tuition') return financialRecordService.payTuition(sid, dto, adminId);
      if (kind === 'bus') return busService.pay(sid, dto, adminId);
      return tripService.pay(sid, tripId, dto, adminId);
    };

    const refund = (
      dto: {
        installmentNumber: number;
        amount: number;
        reason: string;
        refundedAt?: string;
        academicYearId?: string;
      },
      sid = studentId,
    ) => {
      if (kind === 'tuition') return financialRecordService.refundTuition(sid, dto, adminId);
      if (kind === 'bus') return busService.refund(sid, dto, adminId);
      return tripService.refund(sid, tripId, dto, adminId);
    };

    return {
      section,
      record,
      recordModel,
      query: () => capturedQuery,
      pay,
      refund,
      busService,
      tripService,
      financialRecordService,
    };
  };

  describe.each(['tuition', 'bus', 'trip'] as const)('%s pay & refund rules', (kind) => {
    const payMessage =
      kind === 'tuition'
        ? 'تم تسجيل دفعة القسط بنجاح'
        : kind === 'bus'
          ? 'تم تسجيل دفعة الباص بنجاح'
          : 'تم تسجيل دفعة الرحلة بنجاح';

    const refundMessage =
      kind === 'tuition'
        ? 'تم تسجيل استرداد المبلغ بنجاح'
        : kind === 'bus'
          ? 'تم تسجيل استرداد مبلغ الباص بنجاح'
          : 'تم تسجيل استرداد مبلغ الرحلة بنجاح';

    it('rejects invalid studentId or academicYearId and 404s when record is missing', async () => {
      const invalidStudent = build(kind);
      await expect(
        invalidStudent.pay({ installmentNumber: 1, amount: 100, paidAt: '2026-10-01' }, 'bad-id'),
      ).rejects.toBeInstanceOf(BadRequestException);

      const invalidYear = build(kind);
      await expect(
        invalidYear.pay({
          installmentNumber: 1,
          amount: 100,
          paidAt: '2026-10-01',
          academicYearId: 'bad-year',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      const missing = build(kind, { missingRecord: true });
      await expect(
        missing.pay({
          installmentNumber: 1,
          amount: 100,
          paidAt: '2026-10-01',
          academicYearId,
        }),
      ).rejects.toMatchObject({ status: 404, message: 'لا يوجد سجل مالي لهذا الطالب' });
      expect(missing.query()).toEqual({
        studentId: new mongoose.Types.ObjectId(studentId),
        academicYearId: new mongoose.Types.ObjectId(academicYearId),
      });
    });

    it('pay rejects missing installment, already paid installment, and out-of-range amount', async () => {
      const missingInst = build(kind);
      await expect(
        missingInst.pay({ installmentNumber: 9, amount: 100, paidAt: '2026-10-01' }),
      ).rejects.toMatchObject({ status: 404, message: 'القسط رقم 9 غير موجود' });

      const paidInst = build(kind, {
        installments: [{ status: PaymentStatus.PAID, paidAmount: 500 }],
      });
      await expect(
        paidInst.pay({ installmentNumber: 1, amount: 100, paidAt: '2026-10-01' }),
      ).rejects.toMatchObject({ status: 400, message: 'القسط رقم 1 تم سداده بالفعل' });

      const partialInst = build(kind, {
        installments: [{ status: PaymentStatus.PARTIAL, paidAmount: 200 }],
      });
      await expect(
        partialInst.pay({ installmentNumber: 1, amount: 0, paidAt: '2026-10-01' }),
      ).rejects.toMatchObject({
        status: 400,
        message: 'المبلغ يجب أن يكون بين 1 و 300 جنيه (المتبقي من القسط)',
      });
      await expect(
        partialInst.pay({ installmentNumber: 1, amount: 301, paidAt: '2026-10-01' }),
      ).rejects.toMatchObject({
        status: 400,
        message: 'المبلغ يجب أن يكون بين 1 و 300 جنيه (المتبقي من القسط)',
      });
      expect(partialInst.record?.save).not.toHaveBeenCalled();
    });

    it('pay records partial then full payments across installments and updates section status', async () => {
      const fixture = build(kind);

      const first = await fixture.pay({
        installmentNumber: 1,
        amount: 200,
        paidAt: '2026-09-15',
        notes: 'receipt #1',
      });
      expect(first.message).toBe(payMessage);
      expect(fixture.section.installments[0]).toMatchObject({
        paidAmount: 200,
        status: PaymentStatus.PARTIAL,
      });
      expect(fixture.section.installments[0].payments).toEqual([
        {
          recordedAt: now,
          amount: 200,
          paidAt: new Date('2026-09-15'),
          recordedBy: new mongoose.Types.ObjectId(adminId),
          notes: 'receipt #1',
          type: 'payment',
        },
      ]);
      expect(fixture.section.totalPaid).toBe(200);
      expect(fixture.section.status).toBe(FeeStatus.PARTIAL);

      await fixture.pay({ installmentNumber: 1, amount: 300, paidAt: '2026-09-20' });
      expect(fixture.section.installments[0].status).toBe(PaymentStatus.PAID);
      expect(fixture.section.totalPaid).toBe(500);
      expect(fixture.section.status).toBe(FeeStatus.PARTIAL);

      await fixture.pay({ installmentNumber: 2, amount: 500, paidAt: '2026-10-01' });
      expect(fixture.section.totalPaid).toBe(1000);
      expect(fixture.section.status).toBe(FeeStatus.PAID);
      expect(fixture.record?.save).toHaveBeenCalledTimes(3);
    });

    it('refund rejects missing installment, zero paidAmount, and out-of-range amount', async () => {
      const missingInst = build(kind);
      await expect(
        missingInst.refund({ installmentNumber: 9, amount: 100, reason: 'خطأ' }),
      ).rejects.toMatchObject({ status: 404, message: 'القسط رقم 9 غير موجود' });

      const unpaidInst = build(kind);
      await expect(
        unpaidInst.refund({ installmentNumber: 1, amount: 100, reason: 'خطأ' }),
      ).rejects.toMatchObject({
        status: 400,
        message: 'لا توجد مدفوعات مسجلة على القسط رقم 1 لاستردادها',
      });

      const paidInst = build(kind, {
        installments: [{ status: PaymentStatus.PARTIAL, paidAmount: 250 }],
      });
      await expect(
        paidInst.refund({ installmentNumber: 1, amount: 0, reason: 'خطأ' }),
      ).rejects.toMatchObject({
        status: 400,
        message: 'المبلغ المسترد يجب أن يكون بين 1 و 250 جنيه (المبلغ المدفوع حالياً من القسط)',
      });
      await expect(
        paidInst.refund({ installmentNumber: 1, amount: 251, reason: 'خطأ' }),
      ).rejects.toMatchObject({
        status: 400,
        message: 'المبلغ المسترد يجب أن يكون بين 1 و 250 جنيه (المبلغ المدفوع حالياً من القسط)',
      });
      expect(paidInst.record?.save).not.toHaveBeenCalled();
    });

    it('refund updates paidAmount, installment status, section totals, and defaults refundedAt to now', async () => {
      const fixture = build(kind, {
        installments: [{ status: PaymentStatus.PAID, paidAmount: 500 }],
        status: FeeStatus.PARTIAL,
      });

      const partialRefund = await fixture.refund({
        installmentNumber: 1,
        amount: 200,
        reason: 'تعديل',
        refundedAt: '2026-09-25',
      });
      expect(partialRefund.message).toBe(refundMessage);
      expect(fixture.section.installments[0]).toMatchObject({
        paidAmount: 300,
        status: PaymentStatus.PARTIAL,
      });
      expect(fixture.section.installments[0].payments).toEqual([
        {
          recordedAt: now,
          amount: 200,
          paidAt: new Date('2026-09-25'),
          recordedBy: new mongoose.Types.ObjectId(adminId),
          notes: 'تعديل',
          type: 'refund',
        },
      ]);
      expect(fixture.section.totalPaid).toBe(300);
      expect(fixture.section.status).toBe(FeeStatus.PARTIAL);

      await fixture.refund({ installmentNumber: 1, amount: 300, reason: 'إلغاء كامل' });
      expect(fixture.section.installments[0].status).toBe(PaymentStatus.PENDING);
      expect(fixture.section.installments[0].payments[1].paidAt).toEqual(now);
      expect(fixture.section.totalPaid).toBe(0);
      expect(fixture.section.status).toBe(FeeStatus.UNPAID);
      expect(fixture.record?.save).toHaveBeenCalledTimes(2);
    });
  });

  describe('section-specific guards and payment-presence checks', () => {
    it('bus pay/refund refuse when student is not enrolled in bus', async () => {
      const fixture = build('bus', { busEnrolled: false });
      await expect(
        fixture.pay({ installmentNumber: 1, amount: 100, paidAt: '2026-10-01' }),
      ).rejects.toMatchObject({ status: 400, message: 'الطالب غير مسجل في خدمة الباص' });
      await expect(
        fixture.refund({ installmentNumber: 1, amount: 100, reason: 'خطأ' }),
      ).rejects.toMatchObject({ status: 400, message: 'الطالب غير مسجل في خدمة الباص' });
    });

    it('trip pay/refund validate tripId before record lookup and 404 when trip is missing', async () => {
      const badTrip = build('trip');
      await expect(
        badTrip.tripService.pay(
          studentId,
          'bad-trip-id',
          { installmentNumber: 1, amount: 100, paidAt: '2026-10-01' },
          adminId,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(badTrip.recordModel.findOne).not.toHaveBeenCalled();

      const missingTrip = build('trip', { missingTrip: true });
      await expect(
        missingTrip.pay({ installmentNumber: 1, amount: 100, paidAt: '2026-10-01' }),
      ).rejects.toMatchObject({ status: 404, message: 'الرحلة غير موجودة' });
      await expect(
        missingTrip.refund({ installmentNumber: 1, amount: 100, reason: 'خطأ' }),
      ).rejects.toMatchObject({ status: 404, message: 'الرحلة غير موجودة' });
    });

    it('hasAnyPayment refuses plan switches when a voided/refunded payment entry remains in payments[]', async () => {
      const busFixture = build('bus', {
        totalPaid: 0,
        installments: [
          {
            status: PaymentStatus.PENDING,
            paidAmount: 0,
            payments: [{ amount: 100, type: 'payment', voidedAt: now }],
          },
        ],
      });
      (busFixture.busService as unknown as { busPlanModel: unknown }).busPlanModel = {
        findById: () => ({
          exec: async () => ({
            _id: new mongoose.Types.ObjectId(),
            isActive: true,
            fee: 1000,
          }),
        }),
      };
      await expect(
        busFixture.busService.switchPlan(studentId, {
          busPlanId: new mongoose.Types.ObjectId().toString(),
        }),
      ).rejects.toMatchObject({
        status: 400,
        message: 'لا يمكن تغيير خطة الباص بعد سداد أي دفعة من رسوم الباص',
      });

      const tuitionFixture = build('tuition', {
        totalPaid: 0,
        installments: [
          {
            status: PaymentStatus.PENDING,
            paidAmount: 0,
            payments: [{ amount: 100, type: 'payment', voidedAt: now }],
          },
        ],
      });
      await expect(
        tuitionFixture.financialRecordService.switchTuitionInstallmentPlan(studentId, null),
      ).rejects.toMatchObject({
        status: 400,
        message: 'لا يمكن تغيير خطة التقسيط بعد سداد أي قسط دراسي',
      });
    });
  });
});
