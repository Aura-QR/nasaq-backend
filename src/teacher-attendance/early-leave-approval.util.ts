import { Model } from 'mongoose';
import { EARLY_LEAVE_ONLY } from '../duty/schemas/leave-request.schema';

/**
 * Whether an early departure was «بإذن»: the teacher has an approved early
 * leave (استئذان) for that date, whenever it was approved.
 *
 * checkOut() looks for the approval only at the moment she checks out. In
 * practice she asks, leaves at once, and the principal approves that evening,
 * so the stored flag stayed false. Reports therefore decide from the leaves
 * when they are read, and the review paths bring the stored flag back in step.
 *
 * A planned full-day absence never counts: on a day she came in anyway, her
 * check-out is not a sanctioned early leave.
 *
 * Leaves and attendance both store the day at UTC midnight, so the key is the
 * same on both sides.
 */
export const earlyLeaveKey = (teacherId: unknown, date: Date | string): string =>
  `${String(teacherId)}|${new Date(date).toISOString().slice(0, 10)}`;

/** Every approved early leave in the period, as a Set of earlyLeaveKey: one query. */
export async function approvedEarlyLeaveKeys(
  leaveModel: Model<any>,
  from: Date,
  to: Date,
  teacherId?: unknown,
): Promise<Set<string>> {
  const rows: any[] = await leaveModel
    .find({
      date: { $gte: from, $lte: to },
      status: 'approved',
      ...EARLY_LEAVE_ONLY,
      ...(teacherId ? { teacherId } : {}),
    })
    .select('teacherId date')
    .lean()
    .exec();
  return new Set(rows.map((r) => earlyLeaveKey(r.teacherId, r.date)));
}

/**
 * Bring the stored flag of these days in step with the leaves:
 * `earlyLeaveApproved` is whether an approved early leave exists, and
 * `approvedLeaveAt` its leaveAt or null. Only records with a check-out are
 * touched; a day she has not left yet is snapshotted at check-out as before.
 * The minutes are never changed. Returns how many records were updated.
 */
export async function syncEarlyLeaveFlags(
  leaveModel: Model<any>,
  attendanceModel: Model<any>,
  teacherId: unknown,
  dates: (Date | string)[],
): Promise<number> {
  if (!teacherId || dates.length === 0) return 0;
  const days = [...new Set(dates.map((d) => new Date(d).toISOString().slice(0, 10)))].map(
    (label) => new Date(`${label}T00:00:00.000Z`),
  );

  const [leaves, records] = await Promise.all([
    leaveModel
      .find({ teacherId, date: { $in: days }, status: 'approved', ...EARLY_LEAVE_ONLY })
      .select('date leaveAt')
      .lean()
      .exec() as Promise<any[]>,
    attendanceModel
      .find({ teacherId, date: { $in: days }, checkOutAt: { $ne: null } })
      .select('date earlyLeaveApproved approvedLeaveAt')
      .lean()
      .exec() as Promise<any[]>,
  ]);

  const leaveOn = new Map(leaves.map((l) => [earlyLeaveKey(teacherId, l.date), l]));
  let updated = 0;
  for (const record of records) {
    const leave = leaveOn.get(earlyLeaveKey(teacherId, record.date));
    const approved = leave != null;
    const leaveAt = leave?.leaveAt ?? null;
    if (record.earlyLeaveApproved === approved && (record.approvedLeaveAt ?? null) === leaveAt) continue;
    await attendanceModel
      .updateOne({ _id: record._id }, { $set: { earlyLeaveApproved: approved, approvedLeaveAt: leaveAt } })
      .exec();
    updated += 1;
  }
  return updated;
}
