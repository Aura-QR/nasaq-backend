import { Body, Controller, Delete, ForbiddenException, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { SchoolsService } from './schools.service';
import { RegisterSchoolDto } from './dto/register-school.dto';
import { UpdateSchoolDto } from './dto/update-school.dto';
import { UpdateSchoolSettingsDto } from './dto/update-school-settings.dto';
import {
  ActivateSchoolDto,
  ApproveSchoolDto,
  ListSchoolsQueryDto,
  OwnerPasswordDto,
  RejectSchoolDto,
  RenewSchoolDto,
  SchoolNotesDto,
  SuspendSchoolDto,
} from './dto/school-subscription.dto';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { Role } from 'src/auth/enums/role.enum';
import { TenantGuard } from 'src/tenancy/guards/tenant.guard';
import { PlatformOnly } from 'src/tenancy/decorators/platform-only.decorator';
import { Public } from 'src/auth/decorators/public.decorator';
import { CurrentSchool } from 'src/tenancy/decorators/current-school.decorator';
import { CheckAbilities } from '../../casl/decorators/check-abilities.decorator';

@Controller()
export class SchoolsController {
  constructor(private readonly schoolsService: SchoolsService) {}

  // Creates a pending request, not a usable school: no token comes back.
  @Public()
  @Post('schools/register')
  async register(@Body() registerDto: RegisterSchoolDto) {
    return this.schoolsService.register(registerDto);
  }

  @Get('platform/schools')
  @PlatformOnly()
  @UseGuards(JwtAuthGuard, TenantGuard)
  async findAll(@Query() query: ListSchoolsQueryDto) {
    return this.schoolsService.list(query);
  }

  // The school's own subscription, for the "ending soon" banner. Declared
  // before schools/:id so the literal path is never read as an id.
  @Roles(Role.OWNER, Role.SUPERVISOR)
  @Get('schools/me/subscription')
  @UseGuards(JwtAuthGuard, TenantGuard, RolesGuard)
  async mySubscription(@CurrentSchool() schoolId: string) {
    return this.schoolsService.mySubscription(schoolId);
  }

  @Get(['platform/schools/:id', 'schools/:id'])
  @PlatformOnly()
  @UseGuards(JwtAuthGuard, TenantGuard)
  async findOne(@Param('id') id: string) {
    return this.schoolsService.findOne(id);
  }

  @Patch('platform/schools/:id')
  @PlatformOnly()
  @UseGuards(JwtAuthGuard, TenantGuard)
  async update(@Param('id') id: string, @Body() updateDto: UpdateSchoolDto, @CurrentUser() user: any) {
    return this.schoolsService.edit(id, updateDto, user);
  }

  @Post('platform/schools/:id/approve')
  @PlatformOnly()
  @UseGuards(JwtAuthGuard, TenantGuard)
  async approve(@Param('id') id: string, @Body() dto: ApproveSchoolDto, @CurrentUser() user: any) {
    return this.schoolsService.approve(id, dto, user);
  }

  @Post('platform/schools/:id/reject')
  @PlatformOnly()
  @UseGuards(JwtAuthGuard, TenantGuard)
  async reject(@Param('id') id: string, @Body() dto: RejectSchoolDto, @CurrentUser() user: any) {
    return this.schoolsService.reject(id, dto, user);
  }

  @Post('platform/schools/:id/renew')
  @PlatformOnly()
  @UseGuards(JwtAuthGuard, TenantGuard)
  async renew(@Param('id') id: string, @Body() dto: RenewSchoolDto, @CurrentUser() user: any) {
    return this.schoolsService.renew(id, dto, user);
  }

  // The web in production calls this with no body; that still works.
  @Patch('platform/schools/:id/suspend')
  @PlatformOnly()
  @UseGuards(JwtAuthGuard, TenantGuard)
  async suspend(@Param('id') id: string, @Body() dto: SuspendSchoolDto, @CurrentUser() user: any) {
    return this.schoolsService.suspend(id, dto, user);
  }

  // The web in production calls this with no body; that still works while
  // the stored end date is empty or still ahead.
  @Patch('platform/schools/:id/activate')
  @PlatformOnly()
  @UseGuards(JwtAuthGuard, TenantGuard)
  async activate(@Param('id') id: string, @Body() dto: ActivateSchoolDto, @CurrentUser() user: any) {
    return this.schoolsService.activate(id, dto, user);
  }

  @Patch('platform/schools/:id/notes')
  @PlatformOnly()
  @UseGuards(JwtAuthGuard, TenantGuard)
  async updateNotes(@Param('id') id: string, @Body() dto: SchoolNotesDto) {
    return this.schoolsService.updateNotes(id, dto);
  }

  @Post('platform/schools/:id/owner-password')
  @PlatformOnly()
  @UseGuards(JwtAuthGuard, TenantGuard)
  async setOwnerPassword(@Param('id') id: string, @Body() dto: OwnerPasswordDto) {
    return this.schoolsService.setOwnerPassword(id, dto);
  }

  // Pending or rejected requests only; anything else is 409.
  @Delete('platform/schools/:id')
  @PlatformOnly()
  @UseGuards(JwtAuthGuard, TenantGuard)
  async remove(@Param('id') id: string) {
    return this.schoolsService.remove(id);
  }

  // Every school role reads this — check-in screens need the on/off switch
  // and location. Listed by name so service staff, who reach only routes
  // that name them, can still open their check-in screen.
  @Roles(
    Role.OWNER, Role.MANAGER, Role.SUPERVISOR, Role.TEACHER,
    Role.STUDENT, Role.STAFF, Role.SUPER_ADMIN,
  )
  @Get('schools/me/settings')
  @UseGuards(JwtAuthGuard, TenantGuard)
  async getMySettings(@CurrentSchool() schoolId: string) {
    return this.schoolsService.getMySettings(schoolId);
  }

  // Admins only. This one PATCH reaches the passing grade every student in the
  // school is measured against, the active academic year, and the entire teacher
  // check-in security model — location, radius, trusted network IPs, and the
  // on/off switch. It previously carried no role check at all, so any
  // authenticated user in the tenant, a student included, could move all of it.
  //
  // RolesGuard depends only on Reflector, so attaching it here is safe. That is
  // what makes it different from AbilitiesGuard, which must never be attached
  // locally — see the note in grades-criteria.controller.ts.
  //
  // GET stays open on purpose: the teacher check-in screen reads it.
  @CheckAbilities({ action: 'update', subject: 'SchoolSettings' })
  @Patch('schools/me/settings')
  @UseGuards(JwtAuthGuard, TenantGuard, RolesGuard)
  @Roles(Role.OWNER, Role.MANAGER, Role.SUPERVISOR, Role.SUPER_ADMIN)
  async updateMySettings(
    @CurrentSchool() schoolId: string,
    @Body() updateSettingsDto: UpdateSchoolSettingsDto,
    @CurrentUser() user: any,
  ) {
    // A general schoolSettings grant must not let an assistant move the
    // attendance geofence, approve their own network or disable verification.
    const attendanceSettings = [
      'location', 'schoolNetworkIps', 'checkInRadiusMeters',
      'staffCheckInEnabled', 'teacherCheckInEnabled', 'timezone',
      'workSchedule', 'workStartTime',
    ];
    // Decides how every mark in the school is put together.
    if (![Role.OWNER, Role.SUPERVISOR].includes(user.role) &&
        Object.prototype.hasOwnProperty.call(updateSettingsDto, 'gradingSystem')) {
      throw new ForbiddenException('تغيير نظام الدرجات متاح للمالك ومدير المدرسة فقط');
    }
    if (![Role.OWNER, Role.SUPERVISOR].includes(user.role) &&
        attendanceSettings.some(key => Object.prototype.hasOwnProperty.call(updateSettingsDto, key))) {
      throw new ForbiddenException('تعديل إعدادات التحقق من الحضور والدوام متاح للمالك والمشرف فقط');
    }
    return this.schoolsService.updateMySettings(schoolId, updateSettingsDto);
  }
}
