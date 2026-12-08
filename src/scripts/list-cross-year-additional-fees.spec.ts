import * as mongoose from 'mongoose';
import { listCrossYearAdditionalFees } from './list-cross-year-additional-fees';

describe('list-cross-year-additional-fees (read-only)', () => {
  const dbName = `nasaq-cross-year-fees-${Date.now()}`;
  let client: mongoose.mongo.MongoClient;
  let db: mongoose.mongo.Db;

  const school = new mongoose.Types.ObjectId();
  const sara = new mongoose.Types.ObjectId();
  const ahmed = new mongoose.Types.ObjectId();
  const lastYear = new mongoose.Types.ObjectId();
  const thisYear = new mongoose.Types.ObjectId();
  const trip = new mongoose.Types.ObjectId();
  const books = new mongoose.Types.ObjectId();

  const fee = (additionalFeeId: mongoose.Types.ObjectId, paidAmount = 0, payments: any[] = []) => ({
    _id: new mongoose.Types.ObjectId(),
    additionalFeeId,
    name: 'رسوم',
    amount: 100,
    status: paidAmount >= 100 ? 'paid' : 'unpaid',
    paidAmount,
    payments,
  });
  const record = (studentId: mongoose.Types.ObjectId, academicYearId: mongoose.Types.ObjectId, additionalFees: any[]) => ({
    schoolId: school,
    studentId,
    academicYearId,
    additionalFees,
  });

  beforeAll(async () => {
    client = await mongoose.mongo.MongoClient.connect('mongodb://127.0.0.1:27017');
    db = client.db(dbName);
    await db.collection('schools').insertOne({ _id: school, name: 'مدرسة' });
    await db.collection('students').insertMany([{ _id: sara, name: 'سارة' }, { _id: ahmed, name: 'أحمد' }]);
    await db.collection('academicyears').insertMany([{ _id: lastYear, name: '1447' }, { _id: thisYear, name: '1448' }]);
    await db.collection('additionalFees').insertOne({ _id: trip, name: 'رسوم الرحلة', academicYearId: thisYear });
    await db.collection('studentFinancialRecords').insertMany([
      // Sara: the trip fee on both years, paid on last year's copy.
      record(sara, lastYear, [fee(trip, 100, [{ amount: 100 }])]),
      record(sara, thisYear, [fee(trip), fee(books)]),
      // Ahmed: the books fee on this year only — not listed.
      record(ahmed, thisYear, [fee(books)]),
    ]);
  });

  afterAll(async () => {
    await db.dropDatabase();
    await client.close();
  });

  it('lists a fee found on two years of the same student, with what was paid on each copy', async () => {
    const before = await db.collection('studentFinancialRecords').find().toArray();
    const rows = await listCrossYearAdditionalFees(db);

    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({
      schoolName: 'مدرسة',
      additionalFeeId: String(trip),
      feeName: 'رسوم الرحلة',
      feeExists: true,
      studentName: 'سارة',
    });
    const byYear = Object.fromEntries(row.copies.map((c) => [c.academicYear, c]));
    expect(byYear['1447']).toMatchObject({ paidAmount: 100, payments: 1, isFeeYear: false });
    expect(byYear['1448']).toMatchObject({ paidAmount: 0, payments: 0, isFeeYear: true });

    // Read-only.
    expect(await db.collection('studentFinancialRecords').find().toArray()).toEqual(before);
  });
});
