/**
 * Lists teacher attendance records whose stored «بإذن» flag disagrees with the
 * leaves. Writes NOTHING unless --apply is given.
 *
 * checkOut() snapshotted `earlyLeaveApproved` once, at the moment the teacher
 * left. A استئذان approved after that (she asks, leaves at once, the principal
 * approves in the evening) never reached the record. The reports no longer
 * read the flag: they decide from the leaves when they are built. Only the
 * teacher's own history still shows the stored flag, so this repair is
 * optional, and is for the owner to approve.
 *
 * The rule, the same as the reports and the review paths: a record with a
 * check-out is «بإذن» when the teacher has an approved early leave (kind not
 * 'full_day') for that date. `approvedLeaveAt` is that leave's leaveAt, or
 * null. Minutes are never touched.
 *
 *   npx ts-node -r tsconfig-paths/register src/scripts/repair-early-leave-flags.ts
 *   npx ts-node -r tsconfig-paths/register src/scripts/repair-early-leave-flags.ts --school <schoolId>
 *   npx ts-node -r tsconfig-paths/register src/scripts/repair-early-leave-flags.ts --school <schoolId> --apply
 *
 * --apply needs --school: one school at a time, each after its owner says yes.
 */
import * as mongoose from 'mongoose';
import { config } from 'dotenv';

config();

export type FlagMismatch = {
  recordId: string;
  schoolId: string;
  schoolName: string;
  teacherId: string;
  teacherName: string;
  date: string;
  checkOutAt: Date | null;
  earlyLeaveMinutes: number | null;
  stored: { earlyLeaveApproved: boolean; approvedLeaveAt: string | null };
  expected: { earlyLeaveApproved: boolean; approvedLeaveAt: string | null };
  leave: { id: string; leaveAt: string | null; reviewedAt: Date | null } | null;
};

const str = (v: unknown) => (v == null ? '' : String(v));

export async function findFlagMismatches(
  db: mongoose.mongo.Db,
  { schoolId }: { schoolId?: string } = {},
): Promise<FlagMismatch[]> {
  const match: any = { checkOutAt: { $ne: null } };
  if (schoolId) match.schoolId = new mongoose.Types.ObjectId(schoolId);

  const rows = await db
    .collection('teacherAttendance')
    .aggregate([
      { $match: match },
      {
        $lookup: {
          from: 'leaveRequests',
          let: { s: '$schoolId', t: '$teacherId', d: '$date' },
          pipeline: [
            {
              $match: {
                $expr: { $and: [{ $eq: ['$schoolId', '$$s'] }, { $eq: ['$teacherId', '$$t'] }, { $eq: ['$date', '$$d'] }] },
                status: 'approved',
                kind: { $ne: 'full_day' },
              },
            },
            { $project: { leaveAt: 1, reviewedAt: 1 } },
            { $limit: 1 },
          ],
          as: 'leave',
        },
      },
      { $addFields: { leave: { $first: '$leave' } } },
      {
        $addFields: {
          expectedApproved: { $ne: [{ $ifNull: ['$leave', null] }, null] },
          expectedLeaveAt: { $ifNull: ['$leave.leaveAt', null] },
        },
      },
      {
        $match: {
          $expr: {
            $or: [
              { $ne: [{ $ifNull: ['$earlyLeaveApproved', false] }, '$expectedApproved'] },
              { $ne: [{ $ifNull: ['$approvedLeaveAt', null] }, '$expectedLeaveAt'] },
            ],
          },
        },
      },
      { $sort: { schoolId: 1, date: 1 } },
    ])
    .toArray();

  if (!rows.length) return [];

  const byId = async (collection: string, ids: unknown[], projection: Record<string, 1>) =>
    new Map(
      (await db.collection(collection).find({ _id: { $in: ids as any[] } }, { projection }).toArray()).map(
        (d: any) => [str(d._id), d],
      ),
    );
  const [schools, teachers] = await Promise.all([
    byId('schools', [...new Set(rows.map((r: any) => str(r.schoolId)))].map((id) => new mongoose.Types.ObjectId(id)), { name: 1 }),
    byId('teachers', [...new Set(rows.map((r: any) => str(r.teacherId)))].map((id) => new mongoose.Types.ObjectId(id)), { name: 1 }),
  ]);

  return rows.map((r: any) => ({
    recordId: str(r._id),
    schoolId: str(r.schoolId),
    schoolName: schools.get(str(r.schoolId))?.name ?? '—',
    teacherId: str(r.teacherId),
    teacherName: teachers.get(str(r.teacherId))?.name ?? r.name ?? '—',
    date: new Date(r.date).toISOString().slice(0, 10),
    checkOutAt: r.checkOutAt ?? null,
    earlyLeaveMinutes: r.earlyLeaveMinutes ?? null,
    stored: { earlyLeaveApproved: !!r.earlyLeaveApproved, approvedLeaveAt: r.approvedLeaveAt ?? null },
    expected: { earlyLeaveApproved: r.expectedApproved, approvedLeaveAt: r.expectedLeaveAt },
    leave: r.leave ? { id: str(r.leave._id), leaveAt: r.leave.leaveAt ?? null, reviewedAt: r.leave.reviewedAt ?? null } : null,
  }));
}

/** Sets each listed record to its expected flag. Only records still as listed are changed. */
export async function applyFlagRepairs(db: mongoose.mongo.Db, mismatches: FlagMismatch[]): Promise<number> {
  let changed = 0;
  for (const m of mismatches) {
    const result = await db.collection('teacherAttendance').updateOne(
      {
        _id: new mongoose.Types.ObjectId(m.recordId),
        // Old records may have no flag at all; it was listed as false.
        earlyLeaveApproved: m.stored.earlyLeaveApproved ? true : { $ne: true },
        approvedLeaveAt: m.stored.approvedLeaveAt,
      },
      { $set: { earlyLeaveApproved: m.expected.earlyLeaveApproved, approvedLeaveAt: m.expected.approvedLeaveAt } },
    );
    changed += result.modifiedCount;
  }
  return changed;
}

async function main() {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const apply = process.argv.includes('--apply');
  const schoolId = arg('--school');
  if (schoolId && !mongoose.Types.ObjectId.isValid(schoolId)) throw new Error(`--school is not an id: ${schoolId}`);
  if (apply && !schoolId) throw new Error('--apply needs --school <schoolId>: one school at a time, after its owner agrees.');

  const uri = process.env.MONGODB_URI || process.env.DATABASE_URL;
  if (!uri) throw new Error('MONGODB_URI is not set');

  await mongoose.connect(uri);
  try {
    const db = mongoose.connection.db;
    const rows = await findFlagMismatches(db, { schoolId });
    console.log(apply ? 'APPLY — records below are being corrected.' : 'READ-ONLY — nothing was changed. Add --school <id> --apply to correct.');
    console.log(`سجلات حضور لا يطابق فيها «بإذن» المخزَّن الاستئذانات: ${rows.length}\n`);
    for (const r of rows) {
      console.log(
        `  ${r.schoolName} · ${r.date} · ${r.teacherName} (${r.teacherId})  خروج مبكر ${r.earlyLeaveMinutes ?? '—'} د  ` +
          `المخزَّن ${r.stored.earlyLeaveApproved ? 'بإذن' : 'بدون إذن'} ← الصحيح ${r.expected.earlyLeaveApproved ? `بإذن (${r.expected.approvedLeaveAt ?? '—'})` : 'بدون إذن'}` +
          `${r.leave?.reviewedAt ? `  اعتُمد ${new Date(r.leave.reviewedAt).toISOString()}` : ''}  سجل ${r.recordId}`,
      );
    }
    if (apply) {
      const changed = await applyFlagRepairs(db, rows);
      console.log(`\nتم تصحيح ${changed} من ${rows.length}`);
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
