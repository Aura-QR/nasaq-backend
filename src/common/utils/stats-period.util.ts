import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Connection, Types } from 'mongoose';
import { currentScope, currentTermFilter } from '../../terms/current-scope.util';
import { SCHOOL_TIME_ZONE } from './school-date.util';

/**
 * The period a statistics report covers, shared by the platform statistics
 * (`GET /remote-learning/stats`) and the preparation statistics
 * (`GET /preparation/stats`) so both read the same «term» and «month».
 */

/** Longest period one report may cover, in days. A term fits; a whole year does not. */
export const MAX_STATS_DAYS = 200;

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
export const MS_DAY = 86400000;

export interface StatsPeriodQuery {
  from?: string;
  to?: string;
  termId?: string;
}

export interface StatsPeriod {
  /** First day, UTC midnight. */
  from: Date;
  /** Last day (inclusive), UTC midnight. */
  to: Date;
  /** The term the timetable is read from: the one asked for, else the current one. */
  termId: Types.ObjectId | null;
  yearId: Types.ObjectId | null;
  /** A filter on `termId` for lectures of that term. */
  lectureTermFilter: Record<string, any>;
}

/** `YYYY-MM-DD` of a date kept at UTC midnight (attendance, remote days, weekOf). */
export const dayKey = (d: Date | string) => new Date(d).toISOString().slice(0, 10);

const schoolDayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: SCHOOL_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * `YYYY-MM-DD` of an instant (createdAt, startedAt, dueAt) as the school's
 * calendar reads it. A submission at 23:30 Riyadh is that day's, not the
 * next UTC day's. Also right for a date stored at UTC midnight, which is
 * 03:00 the same day in Riyadh.
 */
export const schoolDayKey = (d: Date | string) => schoolDayFormat.format(new Date(d));

const atMidnight = (key: string) => new Date(`${key}T00:00:00.000Z`);

function parseDay(value: string, field: string): Date {
  if (!DATE_ONLY.test(value)) throw new BadRequestException(`${field} بصيغة YYYY-MM-DD`);
  const d = atMidnight(value);
  if (Number.isNaN(d.getTime()) || dayKey(d) !== value) throw new BadRequestException(`${field} غير صالح`);
  return d;
}

/**
 * `from`/`to` (inclusive) when given; otherwise the dates of `termId`, or of
 * the current term. The term, given or current, is also the one whose
 * timetable is read. Refuses more than MAX_STATS_DAYS.
 */
export async function resolveStatsPeriod(conn: Connection, query: StatsPeriodQuery): Promise<StatsPeriod> {
  if (Boolean(query.from) !== Boolean(query.to)) {
    throw new BadRequestException('حدد تاريخ البداية وتاريخ النهاية معًا');
  }
  const Term = conn.models['Term'];

  let term: any = null;
  let fallbackFilter: Record<string, any> = {};
  let yearId: Types.ObjectId | null = null;
  if (query.termId) {
    if (!Types.ObjectId.isValid(query.termId)) throw new BadRequestException('معرّف الفصل الدراسي غير صالح');
    term = Term ? await Term.findById(query.termId).select('startDate endDate academicYearId').lean().exec() : null;
    if (!term) throw new NotFoundException('الفصل الدراسي غير موجود');
  } else {
    const scope = await currentScope(conn);
    yearId = scope.yearId;
    fallbackFilter = currentTermFilter(scope);
    if (scope.termId && Term) {
      term = await Term.findById(scope.termId).select('startDate endDate academicYearId').lean().exec();
    }
  }

  let from: Date;
  let to: Date;
  if (query.from && query.to) {
    from = parseDay(query.from, 'تاريخ البداية');
    to = parseDay(query.to, 'تاريخ النهاية');
  } else {
    if (!term?.startDate || !term?.endDate) {
      throw new BadRequestException('لا يوجد فصل دراسي حالي؛ حدد الفترة');
    }
    // Read in the school's calendar: a term saved at Riyadh midnight is
    // 21:00 UTC the day before.
    from = atMidnight(schoolDayKey(term.startDate));
    to = atMidnight(schoolDayKey(term.endDate));
  }
  if (from > to) throw new BadRequestException('تاريخ البداية بعد تاريخ النهاية');
  if ((to.getTime() - from.getTime()) / MS_DAY + 1 > MAX_STATS_DAYS) {
    throw new BadRequestException(`أقصى مدة للإحصائية ${MAX_STATS_DAYS} يومًا`);
  }

  return {
    from,
    to,
    termId: term?._id ?? null,
    yearId: term?.academicYearId ?? yearId,
    lectureTermFilter: term?._id ? { termId: term._id } : fallbackFilter,
  };
}

/**
 * Bounds for a query on instants that belong to the period's school days.
 * One day of slack on each side; rows are then kept by `schoolDayKey`.
 */
export function instantBounds(period: StatsPeriod) {
  return { $gte: new Date(period.from.getTime() - MS_DAY), $lt: new Date(period.to.getTime() + 2 * MS_DAY) };
}

/** Bounds for dates stored at UTC midnight: the period itself. */
export function dayBounds(period: StatsPeriod) {
  return { $gte: period.from, $lt: new Date(period.to.getTime() + MS_DAY) };
}
