import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema, Types } from 'mongoose';
import { tenantScopedPlugin } from 'src/tenancy/plugins/tenant-scoped.plugin';

export const NOTIFICATION_TYPES = [
  // A teacher's request to leave early, to the school's administrators.
  'leave_requested',
  // Back on site from an approved استئذان, to the school's administrators.
  'leave_returned',
  'leave_approved',
  'leave_rejected',
  'cover_assigned',
  'cover_removed',
  'duty_assigned',
  'duty_removed',
  // Lateness. Three types rather than one, because they are three different
  // things to do: the admin is being informed, the teacher is being asked for
  // something, and the answer is coming back.
  'teacher_late',
  'late_reason_required',
  'late_reason_submitted',
  'student_absent',
  // حد الغياب reached: unexcused days in the term hit the school's limit.
  // To the admins and the family; see AttendanceService.alertAbsenceLimit.
  'absence_limit_reached',
  // The family's side of an absence: the answer coming in, and the school's
  // verdict going back out. Separate types because they are read by different
  // people and mean different things to do.
  'absence_excuse_submitted',
  'absence_excuse_reviewed',
  // The school's ruling on a teacher's account of a lateness.
  'late_reason_reviewed',
  // A teacher's account of a whole day she missed, and the school's ruling
  // on it. Distinct from the student types above and from the lateness ones:
  // the bell routes by type, and an admin tapping a teacher's absence excuse
  // must not land on the families' queue or the latenesses list.
  'teacher_absence_excuse_submitted',
  'teacher_absence_excuse_reviewed',
  // Sent to the teacher after the school day ends, when she recorded no
  // attendance — the absence's equivalent of late_reason_required.
  'teacher_absence_excuse_required',
  // A teacher's unexcused days in the term reached teacherAbsenceAlertDays.
  // To the admins only — the teacher was already asked for an excuse.
  'teacher_absence_limit_reached',
  // What a supervisor saw in a classroom, the teacher's account of it, and
  // the school's ruling. Period-level, unlike the three above, which are the
  // day.
  'lesson_observation_recorded',
  'lesson_observation_explained',
  'lesson_observation_reviewed',
  'lesson_observation_withdrawn',
  // Staff latenesses are their own types rather than reusing the teacher
  // ones: the bell routes by type, and a manager tapping a notice about a
  // supervisor must not land on the teachers' queue with nothing in it.
  'staff_absence_excuse_required',
  'staff_absence_excuse_submitted',
  'staff_absence_excuse_reviewed',
  'staff_late_reason_submitted',
  'staff_late_reason_reviewed',
  // Staff leave is its own request, not the teacher one with a different
  // person on it: there are no lectures to cover, so the notice must not
  // route a manager to the cover screen.
  'staff_leave_requested',
  'staff_leave_approved',
  'staff_leave_rejected',
  'staff_leave_returned',
  // A non-Saudi student's residency document: the family's upload goes to the
  // school for review, and the ruling goes back to the student.
  'residency_document_submitted',
  'residency_document_reviewed',
  // The school declared remote-learning days; sent to students and teachers.
  'remote_day_announced',
  // A teacher accepted or returned lesson homework the student handed in.
  'homework_reviewed',
  // A student handed in lesson homework; sent to the teacher who set it.
  'homework_submitted',
  // A paper waiting on an essay was marked: the student's grade is in.
  'exam_graded',
  // A makeup exam («اختبار بديل») was set for this student.
  'makeup_exam_scheduled',
  // The school let this student leave early («استئذان») — sent to the student.
  'student_early_leave',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/**
 * Types a client should interrupt the user with rather than file away.
 *
 * A notice in a bell is read when somebody opens the bell. These two are
 * useless read late — a teacher asked at noon why they were late at seven has
 * forgotten, and a parent who learns on Thursday that their child missed
 * Sunday learns it too late to do anything.
 */
export const PROMPT_NOTIFICATION_TYPES: readonly NotificationType[] = [
  'late_reason_required',
  'student_absent',
];

/**
 * Something a user needs to be told, held until they read it.
 *
 * There is no push infrastructure in the project — no Firebase, no device
 * tokens — so this is where the school's own notices live. It is also the
 * shape FCM would later deliver rather than replace: a push is a copy of a
 * row, not a different thing.
 *
 * Without it the whole cover feature has a hole in the middle. A manager
 * assigns a substitute at eight in the morning and the substitute, who has no
 * reason to open a screen they were not expecting, never finds out. The class
 * sits empty and the system looks useless.
 */
@Schema({ collection: 'notifications', timestamps: true })
export class Notification extends Document {
  /**
   * No `ref`: a recipient may be a Teacher, a Manager or the Owner, and those
   * live in different collections.
   */
  @Prop({ type: MongooseSchema.Types.ObjectId, required: true, index: true })
  recipientId: Types.ObjectId;

  @Prop({ type: String, enum: NOTIFICATION_TYPES, required: true, index: true })
  type: NotificationType;

  @Prop({ type: String, required: true })
  title: string;

  @Prop({ type: String, default: '' })
  body: string;

  /**
   * Where tapping it should go, and what it is about. Kept loose on purpose:
   * a notice is a message, and pinning it to a rigid payload shape would mean
   * a migration every time a new kind is added.
   */
  @Prop({ type: MongooseSchema.Types.Mixed, default: {} })
  data: Record<string, any>;

  @Prop({ type: Boolean, default: false, index: true })
  read: boolean;

  @Prop({ type: Date, default: null })
  readAt: Date | null;

  schoolId?: Types.ObjectId;
}

export const NotificationSchema = SchemaFactory.createForClass(Notification);
NotificationSchema.plugin(tenantScopedPlugin);

// The two questions asked: "what is unread for me" and "my recent notices".
NotificationSchema.index({ schoolId: 1, recipientId: 1, read: 1 });
NotificationSchema.index({ schoolId: 1, recipientId: 1, createdAt: -1 });
