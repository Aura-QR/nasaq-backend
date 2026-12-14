import { Model, Types } from 'mongoose';
import { AttendanceExcusesService } from '../../attendance/attendance-excuses.service';
import { AttendanceDeps, AttendanceRules } from '../../attendance/attendance-rules';
import { DashboardsService } from '../../dashboards/dashboards.service';
import {
  ResidencyDocumentsService,
  startOfToday,
} from '../../students/residency/residency-documents.service';
import { StudentStatisticsService } from '../../students/student-statistics.service';
import { StudentsService } from '../../students/students.service';

/**
 * FIX-3: Every remaining "today" / current-year calculation uses the school's
 * calendar (Asia/Riyadh) instead of server-local midnight or UTC midnight.
 */
describe('School-day "today" across dashboards, residency, excuses and students (FIX-3)', () => {
  // 00:30 on Monday 14 Dec 2026 in Riyadh (UTC+3), still Sunday 13 Dec in UTC.
  const riyadhAfterMidnight = new Date('2026-12-13T21:30:00.000Z');
  // 10:00 on Monday 14 Dec 2026 in Riyadh (07:00 UTC).
  const riyadhMorning = new Date('2026-12-14T07:00:00.000Z');
  const dec14 = new Date('2026-12-14T00:00:00.000Z');
  const dec15 = new Date('2026-12-15T00:00:00.000Z');

  afterEach(() => jest.useRealTimers());

  describe.each([
    ['00:30 Riyadh (previous UTC day)', riyadhAfterMidnight],
    ['10:00 Riyadh (daytime regression)', riyadhMorning],
  ])('at %s', (_label, clock) => {
    beforeEach(() => jest.useFakeTimers({ now: clock }));

    it('DashboardsService.getTodayAttendanceCount queries [schoolDay, schoolDay + 1d)', async () => {
      const countDocuments = jest.fn().mockResolvedValue(42);
      const service = new DashboardsService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { countDocuments } as never,
        {} as never,
        {} as never,
        {} as never,
      );

      const count = await (
        service as unknown as { getTodayAttendanceCount(): Promise<number> }
      ).getTodayAttendanceCount();

      expect(count).toBe(42);
      expect(countDocuments).toHaveBeenCalledWith({
        date: { $gte: dec14, $lt: dec15 },
      });
    });

    it('ResidencyDocumentsService marks a document expiring on 2026-12-13 as expired and 2026-12-14 as valid', async () => {
      expect(startOfToday().toISOString()).toBe(dec14.toISOString());

      const studentId = new Types.ObjectId();
      const docs = [
        {
          _id: new Types.ObjectId(),
          studentId,
          type: 'iqama',
          otherTypeLabel: null,
          documentNumber: '1',
          issueDate: new Date('2025-12-13T00:00:00.000Z'),
          expiryDate: new Date('2026-12-13T00:00:00.000Z'),
          status: 'approved',
          rejectionReason: null,
          uploadedByRole: 'OWNER',
          reviewedAt: null,
          createdAt: new Date('2025-12-13T00:00:00.000Z'),
          files: [],
        },
        {
          _id: new Types.ObjectId(),
          studentId,
          type: 'passport',
          otherTypeLabel: null,
          documentNumber: '2',
          issueDate: new Date('2025-12-14T00:00:00.000Z'),
          expiryDate: new Date('2026-12-14T00:00:00.000Z'),
          status: 'approved',
          rejectionReason: null,
          uploadedByRole: 'OWNER',
          reviewedAt: null,
          createdAt: new Date('2025-12-14T00:00:00.000Z'),
          files: [],
        },
      ];
      const docModel = {
        find: jest.fn(() => ({ sort: () => ({ exec: async () => docs }) })),
      };
      const service = new ResidencyDocumentsService(
        docModel as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );

      const res = await service.listForStudent(String(studentId));
      expect(res.documents[0].isExpired).toBe(true);
      expect(res.documents[1].isExpired).toBe(false);
    });

    it('StudentStatisticsService residencySummary classifies 2026-12-13 as expired and 2026-12-14 as expiringSoon', async () => {
      const stExpired = {
        _id: new Types.ObjectId().toString(),
        name: 'أحمد',
        classId: 'c1',
        className: 'أ',
      };
      const stValid = {
        _id: new Types.ObjectId().toString(),
        name: 'بدر',
        classId: 'c1',
        className: 'أ',
      };
      const residencyModel = {
        find: jest.fn(() => ({
          select: () => ({
            sort: () => ({
              lean: () => ({
                exec: async () => [
                  {
                    studentId: stExpired._id,
                    status: 'approved',
                    expiryDate: new Date('2026-12-13T00:00:00.000Z'),
                  },
                  {
                    studentId: stValid._id,
                    status: 'approved',
                    expiryDate: new Date('2026-12-14T00:00:00.000Z'),
                  },
                ],
              }),
            }),
          }),
        })),
      };
      const service = new StudentStatisticsService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        residencyModel as never,
      );

      const summary = await (
        service as unknown as {
          residencySummary(
            students: { _id: string; name: string; classId: string; className: string | null }[],
          ): Promise<{ expired: { _id: string }[]; expiringSoon: { _id: string }[]; valid: number }>;
        }
      ).residencySummary([stExpired, stValid]);

      expect(summary.expired.map((s) => s._id)).toEqual([stExpired._id]);
      expect(summary.valid).toBe(1);
      expect(summary.expiringSoon.map((s) => s._id)).toEqual([stValid._id]);
    });

    it('AttendanceExcusesService.pendingExcuses starts the 14-day window from the school day (2026-11-30)', async () => {
      const find = jest.fn((query: Record<string, unknown>) => {
        void query;
        return {
          populate: () => ({
            sort: () => ({ lean: () => ({ exec: async () => [] }) }),
          }),
        };
      });
      const deps = (): AttendanceDeps =>
        ({
          attendanceModel: { find } as unknown as Model<never>,
        }) as unknown as AttendanceDeps;
      const service = new AttendanceExcusesService(deps, {} as AttendanceRules);

      await service.pendingExcuses({ userId: new Types.ObjectId().toString() }, 14);
      const query = find.mock.calls[0][0] as { date: { $gte: Date } };
      expect(query.date.$gte.toISOString()).toBe('2026-11-30T00:00:00.000Z');
    });
  });

  it('StudentsService.create uses the Riyadh year for student number & counter reset at 00:30 Riyadh on 1 Jan', async () => {
    // 00:30 on 1 Jan 2027 in Riyadh, still 21:30 on 31 Dec 2026 in UTC.
    jest.useFakeTimers({ now: new Date('2026-12-31T21:30:00.000Z') });

    let savedStudentFields: Record<string, unknown> | undefined;
    const StudentModelStub = function (this: Record<string, unknown>, data: Record<string, unknown>) {
      Object.assign(this, data);
      savedStudentFields = data;
      this._id = new Types.ObjectId();
      this.save = jest.fn(async () => this);
      this.toObject = () => ({ ...this });
    } as unknown as Model<never> & { findOne: jest.Mock };
    StudentModelStub.findOne = jest.fn().mockResolvedValue(null);

    const counterModel = {
      findOne: jest.fn().mockResolvedValue({ name: 'students_counter', year: '26', count: 12 }),
      findOneAndUpdate: jest.fn().mockResolvedValue({ name: 'students_counter', year: '27', count: 1 }),
    };

    const service = new StudentsService(
      StudentModelStub,
      {} as never,
      counterModel as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { enqueue: jest.fn().mockResolvedValue(undefined) } as never,
    );

    await service.create({
      name: 'طالب جديد',
      email: 'new@example.com',
      gender: 'male',
    } as never);

    // Counter reset checked against Riyadh year '27', not UTC year '26'.
    expect(counterModel.findOneAndUpdate).toHaveBeenNthCalledWith(
      1,
      { name: 'students_counter' },
      { $set: { year: '27', count: 0 } },
      { new: true },
    );
    expect(counterModel.findOneAndUpdate).toHaveBeenNthCalledWith(
      2,
      { name: 'students_counter', year: '27' },
      { $inc: { count: 1 } },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );
    expect(savedStudentFields?.schoolEmail).toBe('au270001@student.auraschool.com');
  });
});
