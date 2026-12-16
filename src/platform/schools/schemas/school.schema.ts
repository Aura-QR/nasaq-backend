import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import {
  SUBSCRIPTION_ACTIONS,
  SUBSCRIPTION_STATUSES,
  SubscriptionAction,
} from '../school-subscription.util';

export const WEEKDAYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;

/** One day of the school week. Times are "HH:mm" in the school's `timezone`. */
@Schema({ _id: false })
export class WorkDay {
  @Prop({ required: true, enum: WEEKDAYS })
  day: string;

  @Prop({ default: true })
  isWorkingDay: boolean;

  /** null on a day off, and on a working day whose hours are not set. */
  @Prop({ type: String, default: null })
  startTime: string | null;

  @Prop({ type: String, default: null })
  endTime: string | null;

  /**
   * Periods on this day, when it differs from the school's usual number.
   *
   * Real weeks are rarely uniform — eight periods early in the week and six on
   * the last day is ordinary. A single school-wide number forced a choice
   * between under-using the long days and scheduling lessons into periods the
   * short day does not have. null means "use the school's number".
   */
  @Prop({ type: Number, default: null, min: 1, max: 20 })
  periodsPerDay: number | null;
}

const WorkDaySchema = SchemaFactory.createForClass(WorkDay);

/**
 * A stretch of days the school does not work, on top of its weekly days off.
 *
 * A range rather than a list of dates: a mid-term break is one thing with a
 * name, and asking somebody to enter ten separate days is how a feature goes
 * unused. A single day is a range whose ends are equal.
 *
 * Dates are stored at UTC midnight, the same key every attendance record uses,
 * so a comparison never has to reason about the hour.
 */
@Schema({ _id: true })
export class SchoolHoliday {
  /** Shown wherever a day is explained as non-working — "إجازة منتصف الفصل". */
  @Prop({ required: true, trim: true })
  name: string;

  @Prop({ type: Date, required: true })
  startDate: Date;

  /** Inclusive. Equal to startDate for a single day. */
  @Prop({ type: Date, required: true })
  endDate: Date;
}

const SchoolHolidaySchema = SchemaFactory.createForClass(SchoolHoliday);

@Schema({ _id: false })
export class SchoolSettings {
  @Prop({ type: Types.ObjectId, ref: 'AcademicYear', default: null })
  activeAcademicYearId?: Types.ObjectId;

  @Prop({ default: 'Asia/Riyadh' })
  timezone: string;

  @Prop({ default: 'ar' })
  language: string;

  @Prop({ default: 3, min: 1 })
  termsPerYear: number;

  @Prop({ default: 50, min: 0, max: 100 })
  defaultPassingGrade: number;

  /**
   * How marks are put together. 'flexible' — each subject's split set in
   * «معايير الدرجات» (the default, and every school before this). 'ministry' —
   * the fixed Saudi template and the annual register; see
   * grade-register/ministry-template.ts. Locked once marks exist.
   */
  @Prop({ type: String, enum: ['flexible', 'ministry'], default: 'flexible' })
  gradingSystem: 'flexible' | 'ministry';

  /** حد الغياب — unexcused days in the term that raise an alert; null is off. */
  @Prop({ type: Number, default: null })
  absenceAlertDays: number | null;

  /**
   * حد غياب المعلمين — a teacher's unexcused days in the term that alert the
   * admins. Separate from the students' limit: schools hold staff to a
   * different number. null is off.
   */
  @Prop({ type: Number, default: null })
  teacherAbsenceAlertDays: number | null;

  @Prop({ type: [String], default: [] })
  localNationalityCodes: string[];

  @Prop({ type: { lat: Number, lng: Number }, default: null })
  location: { lat: number; lng: number } | null;

  @Prop({ default: 150, min: 20, max: 2000 })
  checkInRadiusMeters: number;

  @Prop({ type: [String], default: [] })
  schoolNetworkIps: string[];

  @Prop({ default: false })
  teacherCheckInEnabled: boolean;

  @Prop({ default: false })
  staffCheckInEnabled: boolean;

  /**
   * The school week: which days are worked, and the hours on each.
   *
   * Replaces a single workStartTime. One time for the whole week could not
   * express a short day, and — more importantly — it had no notion of a day
   * off at all, so "who was absent today" reported every teacher in the school
   * every Friday.
   *
   * Empty array = nothing configured. Lateness and early leave are then never
   * computed, and every day is treated as a working day, which is the
   * behaviour a school that has not set this up already has.
   */
  @Prop({ type: [WorkDaySchema], default: [] })
  workSchedule: WorkDay[];

  /**
   * Teaching periods in a school day.
   *
   * `Lecture.slot` accepts 1–20, but nothing recorded how many the school
   * actually runs — so there was no way to know a week's capacity, which is
   * what decides whether a timetable can exist at all.
   *
   * This is the whole school's number. A stage that runs a different day —
   * a kindergarten against a primary — carries its own on `Stage`, and this
   * stays the fallback for every stage that does not.
   */
  @Prop({ default: 7, min: 1, max: 20 })
  periodsPerDay: number;

  /**
   * Days off the weekly schedule cannot express.
   *
   * `workSchedule` says which weekdays are worked, which is right for a
   * Friday and useless for Eid. Without this, a mid-term break counted as
   * absence against every teacher in the school, and the monthly report
   * measured everyone against days nobody was asked to come in on.
   *
   * Empty = the behaviour before this existed.
   */
  @Prop({ type: [SchoolHolidaySchema], default: [] })
  holidays: SchoolHoliday[];
}

const SchoolSettingsSchema = SchemaFactory.createForClass(SchoolSettings);

/**
 * One step in a school's subscription — registered, approved, renewed,
 * suspended, expired… Appended, never edited: it is the answer to "who let
 * this school in, until when, and for how much".
 */
@Schema({ _id: false })
export class SubscriptionEvent {
  @Prop({ required: true, enum: [...SUBSCRIPTION_ACTIONS] })
  action: SubscriptionAction;

  @Prop({ type: Date, required: true })
  at: Date;

  /** The platform admin who did it; null when the system did (register, expiry). */
  @Prop({ type: Types.ObjectId, ref: 'PlatformAdmin', default: null })
  by: Types.ObjectId | null;

  /** The status the school was left in. */
  @Prop({ required: true })
  status: string;

  @Prop()
  plan?: string;

  @Prop({ type: Date, default: undefined })
  endsAt?: Date | null;

  @Prop({ type: Number, default: undefined })
  amount?: number | null;

  @Prop()
  currency?: string;

  @Prop({ trim: true })
  note?: string;
}

const SubscriptionEventSchema = SchemaFactory.createForClass(SubscriptionEvent);

@Schema({ timestamps: true })
export class School extends Document {
  @Prop({ required: true })
  name: string;

  @Prop({ required: true, unique: true, lowercase: true, trim: true })
  slug: string;

  @Prop()
  logo?: string;

  @Prop()
  phone?: string;

  @Prop({ required: true, trim: true })
  email: string;

  @Prop({ default: 'Saudi Arabia' })
  country: string;

  @Prop()
  city?: string;

  @Prop()
  address?: string;

  @Prop({ default: 'trial' })
  subscriptionPlan: string;

  /**
   * See school-subscription.util.ts. isActive follows it — true only for
   * trialing and active — and the two are only ever written together, through
   * statusPatch().
   */
  @Prop({
    required: true,
    enum: [...SUBSCRIPTION_STATUSES],
    default: 'trialing',
  })
  subscriptionStatus: string;

  @Prop({ default: true })
  isActive: boolean;

  /**
   * Last moment the school may be used: 23:59:59.999 Riyadh on the day the
   * super admin picked. null = never expires, which is every school that
   * existed before subscriptions did.
   */
  @Prop({ type: Date, default: null })
  subscriptionEndsAt: Date | null;

  @Prop({ type: Date, default: null })
  subscriptionStartedAt: Date | null;

  /** Who filled in the sign-up form. */
  @Prop({ trim: true })
  contactName?: string;

  @Prop({ type: Number, default: null })
  expectedStudents?: number | null;

  /** Free text from the sign-up form. */
  @Prop({ trim: true, maxlength: 1000 })
  requestMessage?: string;

  /** Internal, super admin only. Never shown to the school. */
  @Prop({ trim: true, maxlength: 4000, default: '' })
  adminNotes: string;

  /** The reason given for the last rejection or suspension. */
  @Prop({ trim: true, default: '' })
  statusReason: string;

  @Prop({ type: [SubscriptionEventSchema], default: [] })
  subscriptionHistory: SubscriptionEvent[];

  @Prop({ type: Types.ObjectId, ref: 'Admin' })
  ownerId?: Types.ObjectId;

  @Prop({ type: SchoolSettingsSchema, default: () => ({}) })
  settings: SchoolSettings;
}

export const SchoolSchema = SchemaFactory.createForClass(School);
// Ensure slug has index
SchoolSchema.index({ slug: 1 }, { unique: true });
// The platform list: tabs by status, newest first.
SchoolSchema.index({ subscriptionStatus: 1, createdAt: -1 });
// The hourly expiry job and the "expiring soon" tab.
SchoolSchema.index({ subscriptionEndsAt: 1 });
