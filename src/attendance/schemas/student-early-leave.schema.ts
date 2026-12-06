import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import mongoose, { Document } from 'mongoose';
import { tenantScopedPlugin } from 'src/tenancy/plugins/tenant-scoped.plugin';

/**
 * A student who left school early («استئذان طالب»).
 *
 * It is not an absence: the student came, then left from period `fromSlot`
 * with the school's permission. So a day with a leave has no `attendance`
 * row, and the periods from `fromSlot` on are kept as "not in the lesson"
 * rather than as an absence the family is told about.
 */
@Schema({ collection: 'student_early_leaves', timestamps: true })
export class StudentEarlyLeave extends Document {
  @Prop({ type: mongoose.Schema.Types.ObjectId, required: true, ref: 'Student', index: true })
  studentId: mongoose.Types.ObjectId;

  @Prop({ type: mongoose.Schema.Types.ObjectId, required: true, ref: 'Class', index: true })
  classId: mongoose.Types.ObjectId;

  /** Midnight UTC of the school day — the same form as `attendance.date`. */
  @Prop({ type: Date, required: true })
  date: Date;

  /** The first period she missed. Periods before it she attended. */
  @Prop({ type: Number, required: true, min: 1 })
  fromSlot: number;

  @Prop({ type: Date, default: () => new Date() })
  leftAt: Date;

  @Prop({ type: String, required: true, trim: true, maxlength: 300 })
  reason: string;

  /** Who came to take her, if anyone — «ولي الأمر», «السائق»… */
  @Prop({ type: String, default: '', trim: true, maxlength: 120 })
  pickedUpBy: string;

  @Prop({ type: mongoose.Schema.Types.ObjectId, default: null })
  recordedBy: mongoose.Types.ObjectId | null;

  @Prop({ type: String, default: '' })
  recordedByName: string;

  createdAt?: Date;
  updatedAt?: Date;
}

export const StudentEarlyLeaveSchema = SchemaFactory.createForClass(StudentEarlyLeave);
StudentEarlyLeaveSchema.plugin(tenantScopedPlugin);

// One leave per student per day.
StudentEarlyLeaveSchema.index({ schoolId: 1, studentId: 1, date: 1 }, { unique: true });
StudentEarlyLeaveSchema.index({ schoolId: 1, classId: 1, date: 1 });
StudentEarlyLeaveSchema.index({ schoolId: 1, date: 1 });
