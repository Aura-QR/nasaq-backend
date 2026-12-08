/**
 * READ-ONLY. Lists additional fees that landed on more than one academic
 * year's financial record of the same student. Changes nothing.
 *
 * Until the fix, creating an additional fee pushed it onto every record the
 * student had, one per academic year, so a fee meant for this year also
 * appeared as a debt on last year's record. For each fee and student found on
 * two or more years it prints the years and, for each copy, what was paid on
 * it — a copy with money on it needs a person to decide which year the
 * payment belongs to. Nothing here can tell which copy is the right one.
 *
 *   npx ts-node -r tsconfig-paths/register src/scripts/list-cross-year-additional-fees.ts
 *   npx ts-node -r tsconfig-paths/register src/scripts/list-cross-year-additional-fees.ts --json
 */
import * as mongoose from 'mongoose';
import { config } from 'dotenv';

config();

export type CrossYearCopy = {
  recordId: string;
  academicYearId: string;
  academicYear: string;
  /** The year the fee itself was created for, when the fee still records it. */
  isFeeYear: boolean | null;
  amount: number;
  paidAmount: number;
  status: string;
  payments: number;
  voidedPayments: number;
};

export type CrossYearFee = {
  schoolId: string;
  schoolName: string;
  additionalFeeId: string;
  feeName: string;
  feeExists: boolean;
  studentId: string;
  studentName: string;
  copies: CrossYearCopy[];
};

const str = (v: unknown) => (v == null ? '' : String(v));

export async function listCrossYearAdditionalFees(db: mongoose.mongo.Db): Promise<CrossYearFee[]> {
  const groups = await db
    .collection('studentFinancialRecords')
    .aggregate([
      { $unwind: '$additionalFees' },
      {
        $group: {
          _id: { schoolId: '$schoolId', studentId: '$studentId', additionalFeeId: '$additionalFees.additionalFeeId' },
          years: { $addToSet: '$academicYearId' },
          name: { $first: '$additionalFees.name' },
          copies: {
            $push: {
              recordId: '$_id',
              academicYearId: '$academicYearId',
              amount: '$additionalFees.amount',
              paidAmount: '$additionalFees.paidAmount',
              status: '$additionalFees.status',
              payments: '$additionalFees.payments',
            },
          },
        },
      },
      { $match: { 'years.1': { $exists: true } } },
      { $sort: { '_id.schoolId': 1, '_id.additionalFeeId': 1, '_id.studentId': 1 } },
    ])
    .toArray();

  if (!groups.length) return [];

  const ids = (key: string) => [...new Map(groups.map((g: any) => [str(g._id[key]), g._id[key]])).values()];
  const yearIds = [...new Map(groups.flatMap((g: any) => g.years).map((y: any) => [str(y), y])).values()];
  const byId = async (collection: string, list: unknown[], projection: Record<string, 1>) =>
    new Map(
      (await db.collection(collection).find({ _id: { $in: list as any[] } }, { projection }).toArray()).map(
        (d: any) => [str(d._id), d],
      ),
    );

  const [schools, students, years, fees] = await Promise.all([
    byId('schools', ids('schoolId'), { name: 1 }),
    byId('students', ids('studentId'), { name: 1 }),
    byId('academicyears', yearIds, { name: 1 }),
    byId('additionalFees', ids('additionalFeeId'), { name: 1, academicYearId: 1 }),
  ]);

  return groups.map((g: any) => {
    const fee: any = fees.get(str(g._id.additionalFeeId));
    const feeYear = fee?.academicYearId ? str(fee.academicYearId) : null;
    return {
      schoolId: str(g._id.schoolId),
      schoolName: schools.get(str(g._id.schoolId))?.name ?? '—',
      additionalFeeId: str(g._id.additionalFeeId),
      feeName: fee?.name ?? g.name ?? '—',
      feeExists: !!fee,
      studentId: str(g._id.studentId),
      studentName: students.get(str(g._id.studentId))?.name ?? '—',
      copies: g.copies.map((c: any) => ({
        recordId: str(c.recordId),
        academicYearId: str(c.academicYearId),
        academicYear: years.get(str(c.academicYearId))?.name ?? '—',
        isFeeYear: feeYear ? feeYear === str(c.academicYearId) : null,
        amount: Number(c.amount) || 0,
        paidAmount: Number(c.paidAmount) || 0,
        status: c.status ?? '—',
        payments: (c.payments ?? []).filter((p: any) => !p.voidedAt).length,
        voidedPayments: (c.payments ?? []).filter((p: any) => p.voidedAt).length,
      })),
    };
  });
}

async function main() {
  const uri = process.env.MONGODB_URI || process.env.DATABASE_URL;
  if (!uri) throw new Error('MONGODB_URI is not set');

  await mongoose.connect(uri);
  try {
    const rows = await listCrossYearAdditionalFees(mongoose.connection.db);
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    const paidCopies = rows.flatMap((r) => r.copies).filter((c) => c.paidAmount > 0).length;
    console.log('READ-ONLY — nothing was changed.');
    console.log(`رسوم إضافية مكررة على أكثر من عام للطالب نفسه: ${rows.length} · نسخ عليها مبالغ مدفوعة: ${paidCopies}\n`);
    for (const r of rows) {
      console.log(`■ ${r.schoolName} (${r.schoolId})`);
      console.log(`  ${r.feeName} (${r.additionalFeeId})${r.feeExists ? '' : ' — الرسوم نفسها محذوفة'} · ${r.studentName} (${r.studentId})`);
      for (const c of r.copies) {
        const mark = c.isFeeYear === null ? '' : c.isFeeYear ? ' · عام الرسوم' : '';
        console.log(
          `    ${c.academicYear} (${c.academicYearId})${mark}  المبلغ ${c.amount}  المدفوع ${c.paidAmount}  الحالة ${c.status}  دفعات ${c.payments}${c.voidedPayments ? ` (+${c.voidedPayments} ملغاة)` : ''}  سجل ${c.recordId}`,
        );
      }
    }
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
