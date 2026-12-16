import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { PASSWORD_MIN_LENGTH_MESSAGE } from '../../../auth/constants/password.constants';
import { SUBSCRIPTION_STATUSES } from '../school-subscription.util';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const END_DATE_MESSAGE = 'تاريخ انتهاء الاشتراك يجب أن يكون بصيغة YYYY-MM-DD';
const DATE_MESSAGE = 'التاريخ يجب أن يكون بصيغة YYYY-MM-DD';

export const SUBSCRIPTION_TYPES = ['trial', 'paid'] as const;
export type SubscriptionType = (typeof SUBSCRIPTION_TYPES)[number];

/** Body of approve and renew: the same decision, made the first time or again. */
export class SubscriptionTermDto {
  /** trial → trialing, paid → active. */
  @IsIn([...SUBSCRIPTION_TYPES], { message: 'نوع الاشتراك يجب أن يكون trial أو paid' })
  type: SubscriptionType;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  plan?: string;

  /** The last day the school may be used. YYYY-MM-DD, today or later. */
  @Matches(DATE_PATTERN, { message: END_DATE_MESSAGE })
  endsAt: string;

  @IsOptional()
  @IsNumber({}, { message: 'المبلغ يجب أن يكون رقمًا' })
  @Min(0, { message: 'المبلغ لا يكون سالبًا' })
  amount?: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class ApproveSchoolDto extends SubscriptionTermDto {}

export class RenewSchoolDto extends SubscriptionTermDto {}

export class RejectSchoolDto {
  @Transform(trim)
  @IsString({ message: 'سبب الرفض مطلوب' })
  @IsNotEmpty({ message: 'سبب الرفض مطلوب' })
  @MaxLength(1000)
  reason: string;
}

/**
 * Optional so the web already in production, which sends no body, keeps
 * working. A missing reason is stored as ''.
 */
export class SuspendSchoolDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

/** endsAt is required only when the stored end date has already passed. */
export class ActivateSchoolDto {
  @IsOptional()
  @Matches(DATE_PATTERN, { message: END_DATE_MESSAGE })
  endsAt?: string;
}

export class SchoolNotesDto {
  @IsString()
  @MaxLength(4000, { message: 'الملاحظات لا تتجاوز 4000 حرف' })
  adminNotes: string;
}

export class OwnerPasswordDto {
  @IsString()
  @MinLength(6, { message: PASSWORD_MIN_LENGTH_MESSAGE })
  @MaxLength(100)
  newPassword: string;
}

export const LIST_SORTS = ['createdAt', 'name', 'subscriptionEndsAt'] as const;

/** GET /platform/schools */
export class ListSchoolsQueryDto {
  /** A status, or `expiring`: live and ending within 30 days. */
  @IsOptional()
  @IsIn([...SUBSCRIPTION_STATUSES, 'expiring'])
  status?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  city?: string;

  @IsOptional()
  @Matches(DATE_PATTERN, { message: DATE_MESSAGE })
  createdFrom?: string;

  @IsOptional()
  @Matches(DATE_PATTERN, { message: DATE_MESSAGE })
  createdTo?: string;

  @IsOptional()
  @Matches(DATE_PATTERN, { message: DATE_MESSAGE })
  endsFrom?: string;

  @IsOptional()
  @Matches(DATE_PATTERN, { message: DATE_MESSAGE })
  endsTo?: string;

  @IsOptional()
  @IsIn([...LIST_SORTS])
  sort?: (typeof LIST_SORTS)[number];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  /** Clamped to 100 by the service rather than refused. */
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number;
}
