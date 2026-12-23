import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  HttpCode,
  HttpStatus,
  BadRequestException,
  Query,
} from '@nestjs/common';
import { TermsService } from './terms.service';
import { TermSetupService } from './term-setup.service';
import { CreateTermDto } from './dto/create-term.dto';
import { UpdateTermDto } from './dto/update-term.dto';
import { CreateTermsBulkDto } from './dto/create-terms-bulk.dto';
import { PrepareTermDto } from './dto/prepare-term.dto';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../auth/enums/role.enum';
import { CheckAbilities } from '../casl/decorators/check-abilities.decorator';

@ApiTags('terms')
@Controller('terms')
export class TermsController {
  constructor(
    private readonly termsService: TermsService,
    private readonly termSetupService: TermSetupService,
  ) {}

  @Roles(Role.OWNER, Role.SUPERVISOR, Role.MANAGER, Role.SUPER_ADMIN)
  @CheckAbilities({ action: 'create', subject: 'AcademicStructure' })
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new term' })
  @ApiResponse({ status: 201, description: 'Term created successfully' })
  @ApiResponse({ status: 409, description: 'Term order conflict' })
  async create(@Body() createTermDto: CreateTermDto) {
    return await this.termsService.create(createTermDto);
  }

  @Roles(Role.OWNER, Role.SUPERVISOR, Role.MANAGER, Role.SUPER_ADMIN)
  @CheckAbilities({ action: 'create', subject: 'AcademicStructure' })
  @Post(['bulk', 'bulk/:academicYearId'])
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create multiple terms for an academic year (accepts academicYearId in URL or body)' })
  @ApiResponse({ status: 201, description: 'Terms created successfully' })
  @ApiResponse({ status: 400, description: 'Duplicate orders in input or missing academicYearId' })
  @ApiResponse({ status: 409, description: 'Term order conflict' })
  async createBulk(
    @Body() createTermsBulkDto: CreateTermsBulkDto,
    @Param('academicYearId') paramYearId?: string,
  ) {
    const targetYearId = paramYearId || createTermsBulkDto.academicYearId;
    if (!targetYearId) {
      throw new BadRequestException('academicYearId must be provided in URL parameters or request body.');
    }
    return await this.termsService.createBulk(
      targetYearId,
      createTermsBulkDto.terms,
    );
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "List the school's terms, or one academic year's with ?academicYearId" })
  @ApiResponse({ status: 200, description: 'Terms fetched successfully' })
  @ApiResponse({ status: 400, description: 'academicYearId is not a valid id' })
  async findAll(@Query('academicYearId') academicYearId?: string) {
    return await this.termsService.findAll(academicYearId);
  }

  @Get('by-year/:academicYearId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get all terms for an academic year' })
  @ApiResponse({ status: 200, description: 'Terms fetched successfully' })
  async findByAcademicYear(@Param('academicYearId') academicYearId: string) {
    return await this.termsService.findByAcademicYear(academicYearId);
  }

  @Roles(Role.OWNER, Role.SUPERVISOR, Role.MANAGER, Role.SUPER_ADMIN)
  @CheckAbilities({ action: 'create', subject: 'AcademicStructure' })
  @Post('copy-from/:targetYearId/:sourceYearId')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Copy terms from a previous academic year' })
  @ApiResponse({ status: 201, description: 'Terms copied successfully' })
  @ApiResponse({ status: 404, description: 'Source year has no terms' })
  @ApiResponse({ status: 409, description: 'Target year already has terms' })
  async copyFromYear(
    @Param('targetYearId') targetYearId: string,
    @Param('sourceYearId') sourceYearId: string,
    @Body() body: { termOverrides?: { order: number; startDate: string; endDate: string }[] },
  ) {
    return await this.termsService.copyFromYear(
      targetYearId,
      sourceYearId,
      body?.termOverrides,
    );
  }

  @Roles(Role.OWNER, Role.SUPERVISOR, Role.MANAGER, Role.SUPER_ADMIN)
  // It writes subjects, assignments and periods, so it needs what each of
  // those needs on its own route.
  @CheckAbilities(
    { action: 'update', subject: 'AcademicStructure' },
    { action: 'create', subject: 'Subject' },
    { action: 'update', subject: 'Teacher' },
    { action: 'create', subject: 'Lecture' },
  )
  @Post(':id/prepare-from/:sourceTermId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Set a term up from another term of the same year (subjects, assignments, timetable)",
    description:
      'dryRun defaults to true: the counts are returned and nothing is written ' +
      'until you send dryRun: false. What the target term already has is kept.',
  })
  @ApiResponse({ status: 200, description: 'What was copied, or would be' })
  @ApiResponse({ status: 400, description: 'Different years, a closed target, or an empty source' })
  @ApiResponse({ status: 404, description: 'Term not found' })
  async prepareFrom(
    @Param('id') id: string,
    @Param('sourceTermId') sourceTermId: string,
    @Body() dto: PrepareTermDto,
  ) {
    return await this.termSetupService.prepareFrom(id, sourceTermId, dto?.dryRun !== false);
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get term by ID' })
  @ApiResponse({ status: 200, description: 'Term fetched successfully' })
  @ApiResponse({ status: 404, description: 'Term not found' })
  async findOne(@Param('id') id: string) {
    return await this.termsService.findOne(id);
  }

  @Roles(Role.OWNER, Role.SUPERVISOR, Role.MANAGER, Role.SUPER_ADMIN)
  @CheckAbilities({ action: 'update', subject: 'AcademicStructure' })
  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update term' })
  @ApiResponse({ status: 200, description: 'Term updated successfully' })
  @ApiResponse({ status: 404, description: 'Term not found' })
  async update(@Param('id') id: string, @Body() updateTermDto: UpdateTermDto) {
    return await this.termsService.update(id, updateTermDto);
  }

  @Roles(Role.OWNER, Role.SUPERVISOR, Role.MANAGER, Role.SUPER_ADMIN)
  @CheckAbilities({ action: 'delete', subject: 'AcademicStructure' })
  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete term' })
  @ApiResponse({ status: 200, description: 'Term deleted successfully' })
  @ApiResponse({ status: 404, description: 'Term not found' })
  async remove(@Param('id') id: string) {
    return await this.termsService.remove(id);
  }
}
