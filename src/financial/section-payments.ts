import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Model } from 'mongoose';
import * as mongoose from 'mongoose';
import { validateObjectId } from '../common/utils/object-id.util';
import { RecordPaymentDto } from './dto/record-payment.dto';
import { RefundPaymentDto } from './dto/refund-payment.dto';
import { FeeStatus, PaymentStatus } from './enums/payment-status.enum';
import { StudentFinancialRecord } from './schemas/student-financial-record.schema';

/**
 * Shared section-level record lookup, payment, refund, and status helpers
 * used across tuition, bus, and trip sections.
 */

export interface StudentRecordQuery {
  studentId: mongoose.Types.ObjectId;
  academicYearId?: mongoose.Types.ObjectId;
}

export interface InstallmentPaymentEntry {
  recordedAt?: Date;
  amount: number;
  paidAt: Date;
  recordedBy: mongoose.Types.ObjectId;
  notes?: string;
  type: string;
}

export interface SectionInstallment {
  installmentNumber: number;
  amount: number;
  status: PaymentStatus;
  paidAmount: number;
  payments: InstallmentPaymentEntry[];
}

export interface PayableSection {
  status: FeeStatus;
  totalPaid: number;
  installments: SectionInstallment[];
}

export function buildStudentRecordQuery(
  studentId: string,
  academicYearId?: string,
): StudentRecordQuery {
  validateObjectId(studentId, 'الطالب');
  const query: StudentRecordQuery = { studentId: new mongoose.Types.ObjectId(studentId) };
  if (academicYearId) {
    validateObjectId(academicYearId, 'العام الدراسي');
    query.academicYearId = new mongoose.Types.ObjectId(academicYearId);
  }
  return query;
}

export async function findStudentRecordOrThrow(
  recordModel: Model<StudentFinancialRecord>,
  studentId: string,
  academicYearId?: string,
): Promise<StudentFinancialRecord> {
  const query = buildStudentRecordQuery(studentId, academicYearId);
  const record = await recordModel.findOne(query).sort({ createdAt: -1 }).exec();
  if (!record) throw new NotFoundException('لا يوجد سجل مالي لهذا الطالب');
  return record;
}

export function computeSectionFeeStatus(
  installments: readonly { status: PaymentStatus }[],
): FeeStatus {
  const allPaid = installments.every((i) => i.status === PaymentStatus.PAID);
  const anyProgress = installments.some(
    (i) => i.status === PaymentStatus.PAID || i.status === PaymentStatus.PARTIAL,
  );
  return allPaid ? FeeStatus.PAID : anyProgress ? FeeStatus.PARTIAL : FeeStatus.UNPAID;
}

/** Anything ever paid on a section — a payment entry counts even if voided or refunded. */
export function hasAnySectionPayment(
  section:
    | {
        totalPaid?: number;
        installments?: readonly {
          status?: PaymentStatus;
          paidAmount?: number;
          payments?: readonly unknown[];
        }[];
      }
    | null
    | undefined,
): boolean {
  if (!section) return false;
  return (
    Number(section.totalPaid || 0) > 0 ||
    (section.installments || []).some(
      (inst) =>
        inst.status === PaymentStatus.PAID ||
        Number(inst.paidAmount || 0) > 0 ||
        (inst.payments?.length || 0) > 0,
    )
  );
}

function findInstallmentOrThrow(section: PayableSection, installmentNumber: number): SectionInstallment {
  const inst = section.installments.find((i) => i.installmentNumber === installmentNumber);
  if (!inst) throw new NotFoundException(`القسط رقم ${installmentNumber} غير موجود`);
  return inst;
}

/** Record an installment payment on a tuition, bus, or trip section and recompute totals. */
export function applyInstallmentPayment(
  section: PayableSection,
  dto: RecordPaymentDto,
  adminId: string,
): void {
  const inst = findInstallmentOrThrow(section, dto.installmentNumber);
  if (inst.status === PaymentStatus.PAID) {
    throw new BadRequestException(`القسط رقم ${dto.installmentNumber} تم سداده بالفعل`);
  }
  const remaining = inst.amount - inst.paidAmount;
  if (dto.amount <= 0 || dto.amount > remaining) {
    throw new BadRequestException(
      `المبلغ يجب أن يكون بين 1 و ${remaining} جنيه (المتبقي من القسط)`,
    );
  }

  inst.payments.push({
    recordedAt: new Date(),
    amount: dto.amount,
    paidAt: new Date(dto.paidAt),
    recordedBy: new mongoose.Types.ObjectId(adminId),
    notes: dto.notes,
    type: 'payment',
  });
  inst.paidAmount += dto.amount;
  inst.status = inst.paidAmount >= inst.amount ? PaymentStatus.PAID : PaymentStatus.PARTIAL;
  section.totalPaid = section.installments.reduce((s, i) => s + i.paidAmount, 0);
  section.status = computeSectionFeeStatus(section.installments);
}

/** Record an installment refund on a tuition, bus, or trip section and recompute totals. */
export function applyInstallmentRefund(
  section: PayableSection,
  dto: RefundPaymentDto,
  adminId: string,
): void {
  const inst = findInstallmentOrThrow(section, dto.installmentNumber);
  if (inst.paidAmount <= 0) {
    throw new BadRequestException(
      `لا توجد مدفوعات مسجلة على القسط رقم ${dto.installmentNumber} لاستردادها`,
    );
  }
  if (dto.amount <= 0 || dto.amount > inst.paidAmount) {
    throw new BadRequestException(
      `المبلغ المسترد يجب أن يكون بين 1 و ${inst.paidAmount} جنيه (المبلغ المدفوع حالياً من القسط)`,
    );
  }

  inst.payments.push({
    recordedAt: new Date(),
    amount: dto.amount,
    paidAt: dto.refundedAt ? new Date(dto.refundedAt) : new Date(),
    recordedBy: new mongoose.Types.ObjectId(adminId),
    notes: dto.reason,
    type: 'refund',
  });
  inst.paidAmount -= dto.amount;
  inst.status =
    inst.paidAmount >= inst.amount
      ? PaymentStatus.PAID
      : inst.paidAmount > 0
        ? PaymentStatus.PARTIAL
        : PaymentStatus.PENDING;
  section.totalPaid = section.installments.reduce((s, i) => s + i.paidAmount, 0);
  section.status = computeSectionFeeStatus(section.installments);
}
