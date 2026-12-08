/**
 * READ-ONLY. Which managers lose what once the remote-learning routes check
 * the lectures permission and /preparation/stats checks preparation.read.
 * Changes nothing.
 *
 * Before, a MANAGER reached all seven remote-learning routes by role alone.
 * Now they need, on «الحصص» (lectures):
 *   read   — the remote days list, the day plan, the stats, the teachers' links
 *   add    — declaring a remote day
 *   delete — cancelling one
 *   edit   — setting a teacher's meeting link
 * and «التحضير» (preparation) read for the preparation statistics.
 *
 * A manager's permissions are her job title's; with no title (or a title that
 * no longer exists) they are the school's MANAGER row, where a missing key
 * falls back to the default (everything allowed for lectures and preparation).
 * In a title a missing key is no access. OWNER and SUPERVISOR hold '*' and
 * lose nothing.
 *
 *   npx ts-node -r tsconfig-paths/register src/scripts/list-manager-lecture-access.ts
 *   npx ts-node -r tsconfig-paths/register src/scripts/list-manager-lecture-access.ts --school مواهب --school يمامة
 *   ... --json
 */
import * as mongoose from 'mongoose';
import { config } from 'dotenv';

config();

type Access = { read: boolean; add: boolean; edit: boolean; delete: boolean };

export type PermissionSet = {
  /** The job title's name, or null for the school's MANAGER row (managers with no title). */
  jobTitle: string | null;
  jobTitleId: string | null;
  managers: number;
  lectures: Access;
  preparation: Access;
  /** What these managers can no longer do. Empty: nothing changes for them. */
  loses: string[];
};

export type SchoolAccess = { schoolId: string; schoolName: string; sets: PermissionSet[] };

const ALL: Access = { read: true, add: true, edit: true, delete: true };
const NONE: Access = { read: false, add: false, edit: false, delete: false };
const accessOf = (value: any, fallback: Access): Access =>
  value && typeof value === 'object'
    ? { read: value.read === true, add: value.add === true, edit: value.edit === true, delete: value.delete === true }
    : fallback;

export function losses(lectures: Access, preparation: Access): string[] {
  const out: string[] = [];
  if (!lectures.read) out.push('صفحات التعليم عن بعد: الأيام، خطة اليوم، الإحصاءات، روابط المعلمين');
  if (!lectures.add) out.push('إعلان يوم تعليم عن بعد');
  if (!lectures.delete) out.push('إلغاء يوم تعليم عن بعد');
  if (!lectures.edit) out.push('تعيين رابط حصة المعلم');
  if (!preparation.read) out.push('إحصاءات التحضير');
  return out;
}

export async function listManagerLectureAccess(
  db: mongoose.mongo.Db,
  { schoolNames = [] }: { schoolNames?: string[] } = {},
): Promise<SchoolAccess[]> {
  const schoolFilter = schoolNames.length
    ? { $or: schoolNames.map((n) => ({ name: { $regex: n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') } })) }
    : {};
  const schools = await db.collection('schools').find(schoolFilter, { projection: { name: 1 } }).toArray();

  // The platform's MANAGER row, used by a school that has none of its own.
  const platformRow: any = await db.collection('permissions').findOne({ schoolId: null, userId: null, role: 'MANAGER' });

  const out: SchoolAccess[] = [];
  for (const school of schools) {
    const [titles, managers, schoolRow] = await Promise.all([
      db.collection('jobTitles').find({ schoolId: school._id }).sort({ name: 1 }).toArray(),
      db.collection('admins').find({ schoolId: school._id, role: 'MANAGER' }, { projection: { jobTitleId: 1 } }).toArray(),
      db.collection('permissions').findOne({ schoolId: school._id, userId: null, role: 'MANAGER' }),
    ]);
    const titleIds = new Set(titles.map((t: any) => String(t._id)));
    const countFor = (id: string) => managers.filter((m: any) => String(m.jobTitleId ?? '') === id).length;
    const untitled = managers.filter((m: any) => !m.jobTitleId || !titleIds.has(String(m.jobTitleId))).length;

    const row: any = schoolRow ?? platformRow;
    const rowLectures = accessOf(row?.permissions?.lectures, ALL);
    const rowPreparation = accessOf(row?.permissions?.preparation, ALL);

    const sets: PermissionSet[] = [
      ...titles.map((t: any) => {
        const lectures = accessOf(t.permissions?.lectures, NONE);
        const preparation = accessOf(t.permissions?.preparation, NONE);
        return {
          jobTitle: t.name as string,
          jobTitleId: String(t._id),
          managers: countFor(String(t._id)),
          lectures,
          preparation,
          loses: losses(lectures, preparation),
        };
      }),
      {
        jobTitle: null,
        jobTitleId: null,
        managers: untitled,
        lectures: rowLectures,
        preparation: rowPreparation,
        loses: losses(rowLectures, rowPreparation),
      },
    ];
    out.push({ schoolId: String(school._id), schoolName: school.name ?? '—', sets });
  }
  return out;
}

async function main() {
  const schoolNames: string[] = [];
  process.argv.forEach((a, i) => {
    if (a === '--school' && process.argv[i + 1]) schoolNames.push(process.argv[i + 1]);
  });
  const uri = process.env.MONGODB_URI || process.env.DATABASE_URL;
  if (!uri) throw new Error('MONGODB_URI is not set');

  await mongoose.connect(uri);
  try {
    const report = await listManagerLectureAccess(mongoose.connection.db, { schoolNames });
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    const yn = (a: Access) => `قراءة ${a.read ? '✓' : '✗'} إضافة ${a.add ? '✓' : '✗'} تعديل ${a.edit ? '✓' : '✗'} حذف ${a.delete ? '✓' : '✗'}`;
    console.log('READ-ONLY — nothing was changed.\n');
    for (const school of report) {
      console.log(`■ ${school.schoolName} (${school.schoolId})`);
      for (const set of school.sets) {
        const label = set.jobTitle ? `«${set.jobTitle}»` : 'بلا مسمى وظيفي (صف المساعد الإداري)';
        console.log(`  ${label} — مساعدون: ${set.managers}`);
        console.log(`    الحصص: ${yn(set.lectures)} · التحضير: قراءة ${set.preparation.read ? '✓' : '✗'}`);
        console.log(`    ${set.loses.length ? `يفقد: ${set.loses.join('؛ ')}` : 'لا يتغير شيء'}`);
      }
      console.log('');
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
