import * as mongoose from 'mongoose';
import { listManagerLectureAccess } from './list-manager-lecture-access';

describe('list-manager-lecture-access (read-only)', () => {
  const dbName = `nasaq-manager-lecture-access-${Date.now()}`;
  let client: mongoose.mongo.MongoClient;
  let db: mongoose.mongo.Db;

  const mawaheb = new mongoose.Types.ObjectId();
  const other = new mongoose.Types.ObjectId();
  const finance = new mongoose.Types.ObjectId();
  const timetable = new mongoose.Types.ObjectId();
  const all = { read: true, add: true, edit: true, delete: true };

  beforeAll(async () => {
    client = await mongoose.mongo.MongoClient.connect('mongodb://127.0.0.1:27017');
    db = client.db(dbName);
    await db.collection('schools').insertMany([
      { _id: mawaheb, name: 'مدارس مواهب الأهلية' },
      { _id: other, name: 'مدرسة أخرى' },
    ]);
    await db.collection('jobTitles').insertMany([
      // No lectures key at all: no access.
      { _id: finance, schoolId: mawaheb, name: 'المالية', permissions: { financial: all } },
      { _id: timetable, schoolId: mawaheb, name: 'الجدول', permissions: { lectures: { read: true, add: true, edit: false, delete: false }, preparation: { read: true } } },
    ]);
    await db.collection('admins').insertMany([
      { schoolId: mawaheb, role: 'MANAGER', jobTitleId: finance },
      { schoolId: mawaheb, role: 'MANAGER', jobTitleId: finance },
      { schoolId: mawaheb, role: 'MANAGER', jobTitleId: timetable },
      { schoolId: mawaheb, role: 'MANAGER', jobTitleId: null },
      { schoolId: mawaheb, role: 'OWNER' },
    ]);
    // The school's MANAGER row has no lectures key: the default, everything.
    await db.collection('permissions').insertOne({ schoolId: mawaheb, userId: null, role: 'MANAGER', permissions: { financial: all } });
  });

  afterAll(async () => {
    await db.dropDatabase();
    await client.close();
  });

  it('reports what each title loses, and the untitled managers, for the schools asked for', async () => {
    const before = await db.collection('jobTitles').find().toArray();
    const report = await listManagerLectureAccess(db, { schoolNames: ['مواهب'] });

    expect(report.map((s) => s.schoolName)).toEqual(['مدارس مواهب الأهلية']);
    const byTitle = Object.fromEntries(report[0].sets.map((s) => [s.jobTitle ?? '(none)', s]));

    expect(byTitle['المالية']).toMatchObject({ managers: 2, lectures: { read: false }, preparation: { read: false } });
    expect(byTitle['المالية'].loses).toHaveLength(5);

    expect(byTitle['الجدول']).toMatchObject({ managers: 1, lectures: { read: true, add: true, edit: false, delete: false } });
    expect(byTitle['الجدول'].loses).toEqual(['إلغاء يوم تعليم عن بعد', 'تعيين رابط حصة المعلم']);

    expect(byTitle['(none)']).toMatchObject({ managers: 1, lectures: all, loses: [] });

    expect(await db.collection('jobTitles').find().toArray()).toEqual(before);
  });
});
