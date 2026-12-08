import * as mongoose from 'mongoose';
import { applyFlagRepairs, findFlagMismatches } from './repair-early-leave-flags';

describe('repair-early-leave-flags', () => {
  const dbName = `nasaq-early-leave-flags-${Date.now()}`;
  let client: mongoose.mongo.MongoClient;
  let db: mongoose.mongo.Db;

  const school = new mongoose.Types.ObjectId();
  const other = new mongoose.Types.ObjectId();
  const huda = new mongoose.Types.ObjectId();
  const mona = new mongoose.Types.ObjectId();
  const sara = new mongoose.Types.ObjectId();
  const day = (label: string) => new Date(`${label}T00:00:00.000Z`);

  const record = (teacherId: mongoose.Types.ObjectId, label: string, extra: any = {}) => ({
    schoolId: school, teacherId, date: day(label), checkInAt: day(label), checkOutAt: day(label),
    earlyLeaveMinutes: 90, earlyLeaveApproved: false, approvedLeaveAt: null, ...extra,
  });
  const leave = (teacherId: mongoose.Types.ObjectId, label: string, extra: any = {}) => ({
    schoolId: school, teacherId, date: day(label), kind: 'early_leave', status: 'approved', leaveAt: '11:30',
    reviewedAt: new Date(), ...extra,
  });

  beforeAll(async () => {
    client = await mongoose.mongo.MongoClient.connect('mongodb://127.0.0.1:27017');
    db = client.db(dbName);
    await db.collection('schools').insertOne({ _id: school, name: 'مواهب' });
    await db.collection('teachers').insertMany([{ _id: huda, name: 'هدى' }, { _id: mona, name: 'منى' }, { _id: sara, name: 'سارة' }]);
    await db.collection('leaveRequests').insertMany([
      leave(huda, '2026-11-12'), // approved after she left: flag stuck false
      leave(mona, '2026-11-12', { status: 'rejected' }),
      leave(sara, '2026-11-12', { kind: 'full_day', leaveAt: null }),
      leave(huda, '2026-11-30', { schoolId: other }), // another school's leave
    ]);
    await db.collection('teacherAttendance').insertMany([
      record(huda, '2026-11-12'), // wrong: should be «بإذن»
      record(mona, '2026-11-12', { earlyLeaveApproved: true, approvedLeaveAt: '11:30' }), // wrong: rejected
      record(sara, '2026-11-12'), // right: a full day does not count
      record(huda, '2026-11-30'), // right: the leave is another school's
      record(huda, '2026-11-13', { checkOutAt: null }), // no check-out: never touched
    ]);
  });

  afterAll(async () => {
    await db.dropDatabase();
    await client.close();
  });

  it('lists only the records whose flag disagrees with the leaves, and writes nothing', async () => {
    const before = await db.collection('teacherAttendance').find().toArray();
    const rows = await findFlagMismatches(db);

    expect(rows.map((r) => `${r.teacherName} ${r.date}`).sort()).toEqual(['منى 2026-11-12', 'هدى 2026-11-12']);
    const hudaRow = rows.find((r) => r.teacherName === 'هدى')!;
    expect(hudaRow).toMatchObject({
      schoolName: 'مواهب',
      earlyLeaveMinutes: 90,
      stored: { earlyLeaveApproved: false, approvedLeaveAt: null },
      expected: { earlyLeaveApproved: true, approvedLeaveAt: '11:30' },
    });
    expect(await db.collection('teacherAttendance').find().toArray()).toEqual(before);
  });

  it('with apply, sets each listed record to what the leaves say, and nothing else', async () => {
    const rows = await findFlagMismatches(db, { schoolId: String(school) });
    expect(await applyFlagRepairs(db, rows)).toBe(2);

    const hudaDay = await db.collection('teacherAttendance').findOne({ teacherId: huda, date: day('2026-11-12') });
    expect(hudaDay).toMatchObject({ earlyLeaveApproved: true, approvedLeaveAt: '11:30', earlyLeaveMinutes: 90 });
    const monaDay = await db.collection('teacherAttendance').findOne({ teacherId: mona });
    expect(monaDay).toMatchObject({ earlyLeaveApproved: false, approvedLeaveAt: null });
    expect(await findFlagMismatches(db)).toEqual([]);
  });
});
