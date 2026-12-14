export type PresencePersonType = 'teacher' | 'staff';
export type PresenceDate = Date | string | null | undefined;

/** Fields read by the existing schedule and school-clock helpers. */
export interface PresenceSettings {
  timezone?: string | null;
  workSchedule?: {
    day: string;
    isWorkingDay?: boolean;
    startTime?: string | null;
    endTime?: string | null;
  }[];
  holidays?: {
    name?: string;
    startDate?: Date | string;
    endDate?: Date | string;
  }[];
}

export interface PresencePeriod {
  personType: PresencePersonType;
  from: Date;
  to: Date;
  workingDates: Date[];
  workingDays: number;
  notYetCounted: Set<string>;
  todayInProgress: boolean;
  now?: Date;
}

export interface PresenceSummaryRow {
  daysPresentOnWorkingDays?: number;
  presentDates?: readonly PresenceDate[];
}

export interface PresenceAbsenceOptions {
  expectedDates?: Date[];
  notYetCounted?: ReadonlySet<string>;
  workDays?: string[];
  excusedDates?: ReadonlySet<string>;
}
