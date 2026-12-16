import { Transform } from 'class-transformer';
import { IsEmail, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { END_DATE_MESSAGE } from './school-subscription.dto';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/**
 * PATCH /platform/schools/:id — the super admin edits a school's details.
 *
 * isActive and subscriptionStatus used to be accepted here, which let a
 * single PATCH set either one without the other and with no history. Status
 * moves only through the approve / reject / renew / suspend / activate routes
 * now.
 */
export class UpdateSchoolDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'اسم المدرسة مطلوب' })
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @Transform(trim)
  @IsEmail({}, { message: 'البريد الإلكتروني غير صحيح' })
  email?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(80)
  city?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  contactName?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  plan?: string;

  /** YYYY-MM-DD, today or later. Stored as the end of that day in Riyadh. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: END_DATE_MESSAGE })
  endsAt?: string;
}
