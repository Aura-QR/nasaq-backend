import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';
import * as mongoose from 'mongoose';
import { tenantScopedPlugin } from 'src/tenancy/plugins/tenant-scoped.plugin';

export enum AdditionalFeeTarget {
  STUDENT = 'student',
  CLASS = 'class',
  ACADEMIC_YEAR = 'academicYear',
  SCHOOL = 'school',
  ALL = 'all',
}

@Schema({ collection: 'additionalFees', timestamps: true })
export class AdditionalFee extends Document {
  @Prop({ required: true })
  name: string;

  @Prop()
  description: string;

  @Prop({ required: true, min: 0 })
  amount: number;

  @Prop({ required: true, enum: AdditionalFeeTarget })
  targetType: AdditionalFeeTarget;

  @Prop({ type: mongoose.Schema.Types.ObjectId, default: null })
  targetId: mongoose.Types.ObjectId | null;

  /**
   * The academic year the fee belongs to: only that year's financial records
   * get it. Fees created before this field existed have none.
   */
  @Prop({ type: mongoose.Schema.Types.ObjectId, ref: 'AcademicYear', default: null })
  academicYearId: mongoose.Types.ObjectId | null;

  @Prop({ type: mongoose.Schema.Types.ObjectId, ref: 'AcademicYear', default: null })
  targetAcademicYearId: mongoose.Types.ObjectId | null;

  @Prop({ type: mongoose.Schema.Types.ObjectId, ref: 'Admin', required: true })
  createdBy: mongoose.Types.ObjectId;
}

export const AdditionalFeeSchema = SchemaFactory.createForClass(AdditionalFee);
AdditionalFeeSchema.plugin(tenantScopedPlugin);

AdditionalFeeSchema.index({ schoolId: 1, targetType: 1 });
