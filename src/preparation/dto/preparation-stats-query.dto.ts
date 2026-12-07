import { ApiProperty } from '@nestjs/swagger';
import { IsMongoId, IsOptional } from 'class-validator';
import { StatsPeriodQueryDto } from '../../common/dto/stats-period-query.dto';

export class PreparationStatsQueryDto extends StatsPeriodQueryDto {
  @ApiProperty({ required: false, description: 'Only this teacher' })
  @IsOptional()
  @IsMongoId({ message: 'معرّف المعلم غير صالح' })
  teacherId?: string;

  @ApiProperty({ required: false, description: 'Only this subject offering' })
  @IsOptional()
  @IsMongoId({ message: 'معرّف المادة غير صالح' })
  subjectOfferingId?: string;
}
