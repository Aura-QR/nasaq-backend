import { Model } from 'mongoose';

/** The key `onLeaveRows` returns for one tracking row. */
export function trackingRowKey(row: { studentId: any; lectureId: any; date: any }): string {
  return `${row.studentId}|${row.lectureId}|${new Date(row.date).getTime()}`;
}

/**
 * The tracking rows that fall in a student's early leave («استئذان»).
 *
 * A row is in the leave when there is a leave for that student on that day
 * and the row's period (`lecture.slot`) is at or after `fromSlot`. She was not
 * in that lesson, but she was not absent either, so readers that compute
 * rates "over the days she was present" leave these rows out.
 *
 * Returns the keys from `trackingRowKey`. Empty when no model is available,
 * which keeps hand-built services in tests on the old behaviour.
 */
export async function onLeaveRows(
  earlyLeaveModel: Model<any> | undefined,
  lectureModel: Model<any> | undefined,
  rows: { studentId: any; lectureId: any; date: any }[],
): Promise<Set<string>> {
  const keys = new Set<string>();
  if (!earlyLeaveModel || !lectureModel || !rows.length) return keys;

  const studentIds = [...new Set(rows.map((r) => String(r.studentId)))];
  const dates = [...new Set(rows.map((r) => new Date(r.date).getTime()))].map((t) => new Date(t));
  const leaves: any[] = await earlyLeaveModel
    .find({ studentId: { $in: studentIds }, date: { $in: dates } })
    .select('studentId date fromSlot')
    .lean()
    .exec();
  if (!leaves.length) return keys;

  const fromSlotOf = new Map<string, number>(
    leaves.map((l) => [`${l.studentId}|${new Date(l.date).getTime()}`, Number(l.fromSlot)]),
  );
  const candidates = rows.filter((r) =>
    fromSlotOf.has(`${r.studentId}|${new Date(r.date).getTime()}`),
  );
  if (!candidates.length) return keys;

  const lectures: any[] = await lectureModel
    .find({ _id: { $in: [...new Set(candidates.map((r) => String(r.lectureId)))] } })
    .select('slot')
    .lean()
    .exec();
  const slotOf = new Map<string, number>(lectures.map((l) => [String(l._id), Number(l.slot)]));

  for (const r of candidates) {
    const slot = slotOf.get(String(r.lectureId));
    const fromSlot = fromSlotOf.get(`${r.studentId}|${new Date(r.date).getTime()}`)!;
    if (slot !== undefined && Number.isFinite(slot) && slot >= fromSlot) {
      keys.add(trackingRowKey(r));
    }
  }
  return keys;
}
