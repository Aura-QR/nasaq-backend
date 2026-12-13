import { NotFoundException } from '@nestjs/common';
import * as mongoose from 'mongoose';
import { dayKeyOrNull } from '../common/utils/calendar-day.util';
import { SetDutySupervisorsDto } from './dto/duty-supervisor.dto';
import { DutyDeps, dayStart } from './duty-common';

/** Duty supervisors: setting and reading who is on duty. */
export class DutySupervisorsService {
  constructor(private readonly deps: () => DutyDeps) {}

  private get supervisorModel() {
    return this.deps().supervisorModel;
  }

  private get teacherModel() {
    return this.deps().teacherModel;
  }

  private get notifications() {
    return this.deps().notifications;
  }

  // ─────────────────────────────────────────────── duty supervisors
  async setSupervisors(dto: SetDutySupervisorsDto, user: any) {
    const date = dayStart(dto.date);
    const ids = [...new Set(dto.teacherIds.map(String))];

    const teachers = await this.teacherModel
      .find({ _id: { $in: ids } })
      .select('name')
      .lean()
      .exec();

    const missing = ids.filter(
      (id) => !teachers.some((t: any) => String(t._id) === id),
    );
    if (missing.length > 0) {
      throw new NotFoundException(`مدرسون غير موجودين: ${missing.join(', ')}`);
    }

    // Names are stored in the same order as the ids so a roster reads back
    // exactly as it was set.
    const byId = new Map(teachers.map((t: any) => [String(t._id), t.name]));

    // Read the roster we are about to replace, so only the people whose duty
    // actually changed get told. Editing the notes on an unchanged roster must
    // not re-notify everyone on it.
    const previous = await this.supervisorModel.findOne({ date }).lean().exec();
    const before = new Set<string>(
      ((previous as any)?.teacherIds ?? []).map((id: any) => String(id)),
    );

    const saved = await this.supervisorModel
      .findOneAndUpdate(
        { date },
        {
          date,
          teacherIds: ids.map((id) => new mongoose.Types.ObjectId(id)),
          teacherNames: ids.map((id) => byId.get(id) ?? ''),
          notes: dto.notes ?? '',
          setBy: user?.userId ?? null,
        },
        { new: true, upsert: true, setDefaultsOnInsert: true },
      )
      .exec();

    // Same reasoning as cover: a supervisor who is not told is not a
    // supervisor. The manager sets the roster in the morning and the teacher,
    // who has no reason to open a screen they were not expecting, never finds
    // out the school is theirs to watch that day.
    const dateLabel = dayKeyOrNull(saved.date);
    const added = ids.filter((id) => !before.has(id));
    const removed = [...before].filter((id) => !ids.includes(id));

    await Promise.all([
      ...added.map((id) =>
        this.notifications.notify({
          recipientId: id,
          type: 'duty_assigned',
          title: 'أنت مناوب اليوم',
          body: [dateLabel, dto.notes || null].filter(Boolean).join(' · '),
          data: { supervisorId: String(saved._id), date: dateLabel },
        }),
      ),
      ...removed.map((id) =>
        this.notifications.notify({
          recipientId: id,
          type: 'duty_removed',
          title: 'تم إلغاء مناوبتك',
          body: dateLabel,
          data: { supervisorId: String(saved._id), date: dateLabel },
        }),
      ),
    ]);

    return {
      message: ids.length === 0 ? 'تم مسح مناوبة اليوم' : 'تم حفظ مناوبة اليوم',
      data: { ...saved.toObject(), date: dayKeyOrNull(saved.date) },
    };
  }

  async getSupervisors(filters: { date?: string; from?: string; to?: string }) {
    const query: any = {};

    if (filters.date) {
      query.date = dayStart(filters.date);
    } else if (filters.from || filters.to) {
      query.date = {};
      if (filters.from) query.date.$gte = dayStart(filters.from);
      if (filters.to) query.date.$lte = dayStart(filters.to);
    } else {
      query.date = dayStart(new Date());
    }

    const rows = await this.supervisorModel
      .find(query)
      .sort({ date: 1 })
      .lean()
      .exec();

    return rows.map((row: any) => ({ ...row, date: dayKeyOrNull(row.date) }));
  }
}
