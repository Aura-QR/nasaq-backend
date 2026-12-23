import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

export class PrepareTermDto {
  @ApiPropertyOptional({
    description:
      'Report what would be copied without writing. Defaults to true: the ' +
      'school sees the numbers before anything is added to the term.',
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}
