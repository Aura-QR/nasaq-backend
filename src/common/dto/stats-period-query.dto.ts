import { ApiProperty } from '@nestjs/swagger';
import { IsMongoId, IsOptional, Matches } from 'class-validator';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The period of a statistics report: `from` and `to`, or a term; the current term by default. */
export class StatsPeriodQueryDto {
  @ApiProperty({ required: false, example: '2026-11-01', description: 'With `to`; inclusive' })
  @IsOptional()
  @Matches(DAY, { message: 'تاريخ البداية بصيغة YYYY-MM-DD' })
  from?: string;

  @ApiProperty({ required: false, example: '2026-11-30', description: 'With `from`; inclusive. At most 200 days.' })
  @IsOptional()
  @Matches(DAY, { message: 'تاريخ النهاية بصيغة YYYY-MM-DD' })
  to?: string;

  @ApiProperty({ required: false, description: "The term's dates, when no from/to. Current term by default." })
  @IsOptional()
  @IsMongoId({ message: 'معرّف الفصل الدراسي غير صالح' })
  termId?: string;
}
