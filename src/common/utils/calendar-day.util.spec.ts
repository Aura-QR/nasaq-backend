import { dayKey, dayKeyOrNull, normalizeDate } from './calendar-day.util';
import { SCHOOL_TIME_ZONE, schoolDayKey, todayAtSchool } from './school-date.util';

// 13 Dec 2026, 21:30 UTC is 00:30 on the 14th in Riyadh: the hours in which
// the UTC calendar and the school's calendar disagree.
const riyadhAfterMidnight = new Date('2026-12-13T21:30:00.000Z');

describe('the UTC calendar (stored days)', () => {
  it.each([
    [new Date('2026-12-13T00:00:00.000Z'), '2026-12-13'],
    [new Date('2026-12-13T20:59:59.999Z'), '2026-12-13'],
    [riyadhAfterMidnight, '2026-12-13'],
    [new Date('2026-12-14T02:59:00.000Z'), '2026-12-14'],
    [new Date('2024-02-29T12:00:00.000Z'), '2024-02-29'],
    ['2026-12-13', '2026-12-13'],
    ['2026-12-14T01:00:00+03:00', '2026-12-13'],
  ])('dayKey(%j) is %s', (input, key) => {
    expect(dayKey(input)).toBe(key);
    expect(dayKeyOrNull(input)).toBe(key);
  });

  it('dayKey throws for something that is not a date; dayKeyOrNull gives null', () => {
    expect(() => dayKey('nope')).toThrow(RangeError);
    expect(() => dayKey(new Date('nope'))).toThrow(RangeError);
    expect(dayKeyOrNull('nope')).toBeNull();
    expect(dayKeyOrNull(new Date('nope'))).toBeNull();
  });

  it('dayKey reads null as the epoch; dayKeyOrNull gives null for no date', () => {
    expect(dayKey(null)).toBe('1970-01-01');
    expect(dayKeyOrNull(null)).toBeNull();
    expect(dayKeyOrNull(undefined)).toBeNull();
    expect(dayKeyOrNull('')).toBeNull();
  });

  it.each([
    [new Date('2026-12-13T00:00:00.000Z'), '2026-12-13T00:00:00.000Z'],
    [riyadhAfterMidnight, '2026-12-13T00:00:00.000Z'],
    ['2026-12-14T01:00:00+03:00', '2026-12-13T00:00:00.000Z'],
    ['2026-12-31', '2026-12-31T00:00:00.000Z'],
  ])('normalizeDate(%j) is the UTC midnight %s', (input, midnight) => {
    expect(normalizeDate(input).toISOString()).toBe(midnight);
  });
});

describe('"today" at 00:30 Riyadh', () => {
  beforeEach(() => jest.useFakeTimers({ now: riyadhAfterMidnight }));
  afterEach(() => jest.useRealTimers());

  it('the school is on the 14th', () => {
    expect(SCHOOL_TIME_ZONE).toBe('Asia/Riyadh');
    expect(todayAtSchool()).toBe('2026-12-14');
    expect(schoolDayKey(new Date())).toBe('2026-12-14');
  });

  // Pinned as it is: normalizeDate() is UTC today, still the 13th here.
  it('normalizeDate() with no argument is still the 13th', () => {
    expect(normalizeDate().toISOString()).toBe('2026-12-13T00:00:00.000Z');
    expect(dayKey(new Date())).toBe('2026-12-13');
  });
});

describe('the school calendar', () => {
  it.each([
    [new Date('2026-12-13T20:59:59.999Z'), '2026-12-13'],
    [new Date('2026-12-13T21:00:00.000Z'), '2026-12-14'],
    [new Date('2026-12-31T21:30:00.000Z'), '2027-01-01'],
    // A day stored at UTC midnight is 03:00 the same day in Riyadh.
    [new Date('2026-12-13T00:00:00.000Z'), '2026-12-13'],
    ['2026-12-13', '2026-12-13'],
  ])('schoolDayKey(%j) and todayAtSchool at that moment are %s', (input, key) => {
    expect(schoolDayKey(input)).toBe(key);
    expect(todayAtSchool(new Date(input))).toBe(key);
  });
});
