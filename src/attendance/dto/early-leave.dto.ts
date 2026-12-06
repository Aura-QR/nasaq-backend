import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsMongoId,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreateEarlyLeaveDto {
  @IsNotEmpty()
  @IsMongoId()
  @ApiProperty({ description: 'The student who is leaving' })
  studentId: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'التاريخ بصيغة YYYY-MM-DD' })
  @ApiPropertyOptional({ description: 'School day, YYYY-MM-DD. Defaults to today at school.', example: '2026-12-06' })
  date?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  @ApiProperty({ description: 'The first period she misses', example: 5 })
  fromSlot: number;

  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'سبب الاستئذان مطلوب' })
  @MaxLength(300)
  @ApiProperty({ description: 'Why she is leaving', example: 'موعد طبي' })
  reason: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  @ApiPropertyOptional({ description: 'Who picked her up', example: 'والدها' })
  pickedUpBy?: string;

  /**
   * She was already marked absent today. Sending true deletes that absence so
   * the leave can be recorded; without it the request is refused with 409.
   */
  @IsOptional()
  @IsBoolean()
  @ApiPropertyOptional({ description: 'Delete today\'s absence for her, if one is recorded' })
  liftAbsence?: boolean;
}

export class ListEarlyLeavesQueryDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'التاريخ بصيغة YYYY-MM-DD' })
  @ApiPropertyOptional({ description: 'School day, YYYY-MM-DD. Defaults to today.' })
  date?: string;

  @IsOptional()
  @IsMongoId()
  @ApiPropertyOptional({ description: 'Only this class' })
  classId?: string;
}
