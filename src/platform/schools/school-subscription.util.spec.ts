import {
  daysLeft,
  endOfSchoolDay,
  isDateKey,
  schoolAccessBlock,
  startOfSchoolDay,
  statusPatch,
} from './school-subscription.util';

describe('school subscription helpers', () => {
  it('isActive follows the status', () => {
    expect(statusPatch('trialing')).toEqual({ subscriptionStatus: 'trialing', isActive: true });
    expect(statusPatch('active')).toEqual({ subscriptionStatus: 'active', isActive: true });
    for (const status of ['pending', 'expired', 'suspended', 'rejected', 'cancelled', 'past_due'] as const) {
      expect(statusPatch(status).isActive).toBe(false);
    }
  });

  it('an end date is the last millisecond of that day in Riyadh', () => {
    expect(endOfSchoolDay('2027-06-30').toISOString()).toBe('2027-06-30T20:59:59.999Z');
    expect(startOfSchoolDay('2027-06-30').toISOString()).toBe('2027-06-29T21:00:00.000Z');
  });

  it('accepts only real calendar days', () => {
    expect(isDateKey('2028-02-29')).toBe(true);
    expect(isDateKey('2027-02-29')).toBe(false);
    expect(isDateKey('2027-13-01')).toBe(false);
    expect(isDateKey('2027-6-1')).toBe(false);
    expect(isDateKey(undefined)).toBe(false);
  });

  it('daysLeft counts Riyadh days, not UTC ones', () => {
    // 23:30 UTC on 1 June is already 2 June in Riyadh.
    const now = new Date('2027-06-01T23:30:00.000Z');
    expect(daysLeft(endOfSchoolDay('2027-06-02'), now)).toBe(0);
    expect(daysLeft(endOfSchoolDay('2027-06-16'), now)).toBe(14);
    expect(daysLeft(endOfSchoolDay('2027-06-01'), now)).toBe(-1);
    expect(daysLeft(null, now)).toBeNull();
  });

  it('blocks by status, and a live school past its end date as expired', () => {
    const now = new Date('2027-06-01T12:00:00.000Z');
    expect(schoolAccessBlock({ isActive: false, subscriptionStatus: 'pending' }, now)).toMatchObject({
      code: 'SCHOOL_PENDING',
      expire: false,
    });
    expect(schoolAccessBlock({ isActive: false, subscriptionStatus: 'past_due' }, now)?.code).toBe('SCHOOL_SUSPENDED');
    expect(
      schoolAccessBlock({ isActive: true, subscriptionStatus: 'active', subscriptionEndsAt: new Date('2027-06-01T12:00:00.000Z') }, now),
    ).toMatchObject({ code: 'SCHOOL_EXPIRED', expire: true });
    expect(
      schoolAccessBlock({ isActive: true, subscriptionStatus: 'active', subscriptionEndsAt: new Date('2027-06-01T12:00:00.001Z') }, now),
    ).toBeNull();
    expect(schoolAccessBlock({ isActive: true, subscriptionStatus: 'trialing', subscriptionEndsAt: null }, now)).toBeNull();
  });
});
