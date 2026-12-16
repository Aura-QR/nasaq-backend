import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Admin } from 'src/admin/schemas/admin.schema';
import { Student } from 'src/students/schemas/student.schema';
import { Teacher } from 'src/teachers/schemas/teacher.schema';
import { School } from 'src/platform/schools/schemas/school.schema';
import { expireSchool, schoolAccessBlock } from 'src/platform/schools/school-subscription.util';
import { LoginUserDto } from './dto/user.login.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { AuthJwtPayload } from './types/auth.jwtPayload';
import { Role } from './enums/role.enum';
import { PasswordUtil } from './utils/password.util';
import { PermissionsService } from 'src/permissions/permissions.service';
import { PERMISSIONS_VERSION } from 'src/permissions/default-permissions';
import { EmailService } from 'src/email/email.service';

import { PlatformAdmin } from 'src/platform/platform-admins/schemas/platform-admin.schema';
import { generateOtp, otpExpiry as otpExpiryDate } from '../common/utils/otp.util';

@Injectable()
export class AuthService {
    constructor(
        @InjectModel(Admin.name) private adminModel: Model<Admin>,
        @InjectModel(Student.name) private studentModel: Model<Student>,
        @InjectModel(Teacher.name) private teacherModel: Model<Teacher>,
        @InjectModel(School.name) private schoolModel: Model<School>,
        @InjectModel(PlatformAdmin.name) private platformAdminModel: Model<PlatformAdmin>,
        private jwtService: JwtService,
        private permissionsService: PermissionsService,
        private emailService: EmailService,
    ){}

    /**
     * What a person is called: an admin's full name or username, a teacher's
     * or student's name. Carried in the token so «reviewed by» is not blank.
     */
    static displayName(user: any): string | undefined {
        const full = [user?.firstName, user?.familyName].filter(Boolean).join(' ');
        const name = String(user?.fullName || user?.name || full || user?.username || '').trim();
        return name || undefined;
    }

    async login(loginDto: LoginUserDto) {
        const { identifier, password } = loginDto;

        // 1. Check Platform Super Admin
        const platformAdmin = await this.platformAdminModel
            .findOne({ email: identifier.toLowerCase().trim() })
            .select('+password');

        if (platformAdmin && platformAdmin.isActive) {
            const isPasswordValid = await PasswordUtil.compare(password, platformAdmin.password);
            if (isPasswordValid) {
                const payload: AuthJwtPayload = {
                    sub: platformAdmin._id.toString(),
                    email: platformAdmin.email,
                    role: 'SUPER_ADMIN',
                    schoolId: null,
                    permissions: [
                        'platform.schools.manage',
                        'platform.subscriptions.manage',
                        'platform.plans.manage',
                        'platform.analytics.view',
                    ],
                };
                const accessToken = await this.jwtService.signAsync(payload);
                return {
                    accessToken,
                    requiresPasswordSetup: false,
                    user: {
                        id: platformAdmin._id,
                        name: platformAdmin.name,
                        email: platformAdmin.email,
                        role: 'SUPER_ADMIN',
                        schoolId: null,
                    },
                    permissions: payload.permissions,
                };
            }
        }

        let filterSchoolId: any = null;
        if (loginDto.schoolSlug) {
            const school = await this.schoolModel.findOne({ slug: loginDto.schoolSlug.toLowerCase().trim() })
                .setOptions({ skipTenantScope: true });
            if (school) {
                filterSchoolId = school._id;
            } else {
                throw new UnauthorizedException('المدرسة المطلوبة غير موجودة');
            }
        } else if (loginDto.schoolId) {
            filterSchoolId = loginDto.schoolId;
        }

        let user: any = null;
        let role: string;

        // Lookup Admin/Owner/Manager
        const adminQuery: any = {
            $or: [{ email: identifier }, { username: identifier }]
        };
        if (filterSchoolId) {
            adminQuery.schoolId = filterSchoolId;
        }
        // +password: the hash is select:false on the schema, so it must be asked
        // for explicitly here. Removing this locks every admin out of the system.
        const admins = await this.adminModel.find(adminQuery)
            .select('+password')
            .setOptions({ skipTenantScope: true });

        if (admins.length > 0) {
            if (admins.length > 1 && !filterSchoolId) {
                throw new UnauthorizedException('تم العثور على حسابات متعددة بالبريد الإلكتروني هذا. يرجى تحديد المدرسة.');
            }
            user = admins[0];
            role = user.role;
        } else {
            // Lookup Teacher
            const teacherQuery: any = { email: identifier };
            if (filterSchoolId) {
                teacherQuery.schoolId = filterSchoolId;
            }
            // +password: select:false on the schema — see the admin lookup above.
            const teachers = await this.teacherModel.find(teacherQuery)
                .select('+password')
                .setOptions({ skipTenantScope: true });

            if (teachers.length > 0) {
                if (teachers.length > 1 && !filterSchoolId) {
                    throw new UnauthorizedException('تم العثور على حسابات متعددة بالبريد الإلكتروني هذا. يرجى تحديد المدرسة.');
                }
                user = teachers[0];
                role = Role.TEACHER;
            } else {
                // Lookup Student
                const studentQuery: any = {
                    $or: [{ email: identifier }, { schoolEmail: identifier }]
                };
                if (filterSchoolId) {
                    studentQuery.schoolId = filterSchoolId;
                }
                const students = await this.studentModel.find(studentQuery)
                    .select('+password')
                    .setOptions({ skipTenantScope: true });

                if (students.length > 0) {
                    if (students.length > 1 && !filterSchoolId) {
                        throw new UnauthorizedException('تم العثور على حسابات متعددة بالبريد الإلكتروني هذا. يرجى تحديد المدرسة.');
                    }
                    user = students[0];
                    role = Role.STUDENT;
                }
            }
        }

        if (!user) {
            throw new UnauthorizedException('بيانات الدخول غير صحيحة');
        }

        // Verify school active status
        if (user.schoolId) {
            const school = await this.schoolModel.findById(user.schoolId)
                .setOptions({ skipTenantScope: true })
                .lean();
            if (!school) {
                throw new UnauthorizedException('المدرسة التابع لها هذا الحساب غير موجودة');
            }
            // Pending, expired, suspended or rejected — each with its own
            // message and a code the web picks its screen by. A school still
            // marked live past its end date is expired now, not at the next
            // cron run. Checked before the password, as it always was.
            const block = schoolAccessBlock(school);
            if (block) {
                if (block.expire) {
                    await expireSchool(this.schoolModel, school._id as any).catch(() => undefined);
                }
                throw new UnauthorizedException({ code: block.code, message: block.message });
            }
        }

        // Student without a password must set one first via admin
        if (role === Role.STUDENT && !user.hasPassword) {
            throw new UnauthorizedException('لم يتم تعيين كلمة مرور لهذا الحساب بعد، يرجى التواصل مع الإدارة');
        }

        const isPasswordValid = await PasswordUtil.compare(password, user.password);
        if (!isPasswordValid) {
            throw new UnauthorizedException('بيانات الدخول غير صحيحة');
        }

        // A teacher whose service ended (or who was switched off) kept signing
        // in: nothing here looked at isActive. Checked after the password so
        // the message does not reveal that an account exists.
        if (role === Role.TEACHER && user.isActive === false) {
            throw new UnauthorizedException('هذا الحساب موقوف، يرجى مراجعة إدارة المدرسة');
        }

        // Fetch flat permissions
        let permissions: string[] = [];
        let jobTitle: { id: string; name: string } | null = null;
        if (role === 'OWNER' || role === 'SUPERVISOR') {
            permissions = ['*'];
        } else if (role === 'MANAGER') {
            // The school's MANAGER row, not the array on this admin document.
            //
            // Every manager used to carry its own hand-written list, so the
            // role meant something different for each account and there was no
            // single place to read or change it. It is one role now, defined in
            // default-permissions.ts and adjustable per school through
            // PATCH /permissions/MANAGER.
            //
            // admin.permissions is left on the document untouched — it is no
            // longer read for authorisation.
            //
            // A job title, when the owner assigned one, replaces that row for
            // this account only.
            ({ permissions, jobTitle } = await this.permissionsService.resolveManagerPermissions(
                user.schoolId?.toString(),
                user.jobTitleId?.toString(),
            ));
        } else if (role === Role.STAFF) {
            // Service staff hold no school permission. They sign in to record
            // their own attendance, which is guarded by role, not permission.
            //
            // Explicit rather than left to the final branch: that branch looks
            // up a permission row for the role and creates one when none
            // exists, and the Permission schema does not accept STAFF — so a
            // guard's first sign-in would have failed with a validation error.
            permissions = [];
        } else if (role === Role.TEACHER) {
            const basePerms = await this.permissionsService.getFlatPermissions(
                Role.TEACHER,
                user.schoolId?.toString()
            );
            if (user.isManager) {
                // A promoted teacher gets the same MANAGER set as an admin
                // manager, merged on top of their own teaching rights — so
                // "manager" means one thing regardless of which door you came
                // through. teacher.managerPermissions is no longer read.
                const manager = await this.permissionsService.resolveManagerPermissions(
                    user.schoolId?.toString(),
                    user.jobTitleId?.toString(),
                );
                jobTitle = manager.jobTitle;
                permissions = Array.from(new Set([...basePerms, ...manager.permissions]));
            } else {
                permissions = basePerms;
            }
        } else {
            permissions = await this.permissionsService.getFlatPermissions(
                role,
                user.schoolId?.toString(),
                user._id.toString()
            );
        }

        const payload: AuthJwtPayload = {
            sub: user._id.toString(),
            email: user.email,
            role: role,
            schoolId: user.schoolId ? user.schoolId.toString() : null,
            permissions: permissions,
            permissionsVersion: PERMISSIONS_VERSION,
            name: AuthService.displayName(user),
        };

        const accessToken = await this.jwtService.signAsync(payload);

        return {
            accessToken,
            requiresPasswordSetup: false,
            user: {
                id: user._id,
                email: user.email,
                role: role,
                schoolId: user.schoolId,
                jobTitle,
                // So a client can greet a person by name. A guard's email is a
                // generated placeholder, and its prefix is not a name.
                username: user.username ?? undefined,
                fullName: user.fullName || user.name || undefined,
                jobLabel: user.jobLabel || undefined,
            },
            permissions
        };
    }

    // ─────────────────────────────────────────────────────────────────────────
    // FORGOT PASSWORD — sends a 6-digit OTP to the user's registered email
    // Works for: TEACHER | STUDENT | OWNER | MANAGER | SUPERVISOR
    // Uses skipTenantScope for cross-tenant lookup by email
    // Always returns a generic message regardless of whether the email exists
    // (prevents email enumeration)
    // ─────────────────────────────────────────────────────────────────────────
    async forgotPassword(dto: ForgotPasswordDto): Promise<{ message: string }> {
        const { email, role, schoolSlug, schoolId: rawSchoolId } = dto;
        const cleanEmail = email.toLowerCase().trim();

        // Resolve optional schoolId to narrow cross-tenant lookups
        let filterSchoolId: any = rawSchoolId || null;
        if (schoolSlug) {
            const school = await this.schoolModel
                .findOne({ slug: schoolSlug.toLowerCase().trim() })
                .setOptions({ skipTenantScope: true });
            if (school) filterSchoolId = school._id;
        }

        // Generic response — never reveal whether the email is registered
        const genericResponse = {
            message: 'إذا كان البريد الإلكتروني مسجلاً، سيتم إرسال رمز التحقق إليه خلال لحظات',
        };

        const otp = generateOtp();
        const otpExpiry = otpExpiryDate();

        try {
            if (role === Role.TEACHER) {
                const query: any = { email: cleanEmail };
                if (filterSchoolId) query.schoolId = filterSchoolId;

                const teacher = await this.teacherModel
                    .findOne(query)
                    .setOptions({ skipTenantScope: true });
                if (!teacher) return genericResponse;

                await this.teacherModel.findByIdAndUpdate(
                    teacher._id,
                    { $set: { otp, otpExpiry } },
                    { skipTenantScope: true },
                );
                await this.emailService.sendPasswordResetOtp(teacher.email, otp);

            } else if (role === Role.STUDENT) {
                const query: any = { $or: [{ email: cleanEmail }, { schoolEmail: cleanEmail }] };
                if (filterSchoolId) query.schoolId = filterSchoolId;

                const student = await this.studentModel
                    .findOne(query)
                    .setOptions({ skipTenantScope: true });
                if (!student) return genericResponse;

                await this.studentModel.findByIdAndUpdate(
                    student._id,
                    { $set: { otp, otpExpiry } },
                    { skipTenantScope: true },
                );
                await this.emailService.sendPasswordResetOtp(cleanEmail, otp);

            } else if (
                role === 'OWNER' ||
                role === 'MANAGER' ||
                role === 'SUPERVISOR' ||
                role === 'STAFF'
            ) {
                const query: any = { email: cleanEmail };
                if (filterSchoolId) query.schoolId = filterSchoolId;

                const admin = await this.adminModel
                    .findOne(query)
                    .setOptions({ skipTenantScope: true });
                if (!admin) return genericResponse;

                await this.adminModel.findByIdAndUpdate(
                    admin._id,
                    { $set: { otp, otpExpiry } },
                    { skipTenantScope: true },
                );
                await this.emailService.sendPasswordResetOtp(admin.email, otp);

            } else {
                throw new BadRequestException('دور المستخدم غير صالح');
            }
        } catch (err) {
            // Re-throw validation errors; swallow transient failures (e.g. email delivery)
            if (err instanceof BadRequestException) throw err;
        }

        return genericResponse;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // RESET PASSWORD — validates OTP then sets the new hashed password
    // Works for: TEACHER | STUDENT | OWNER | MANAGER | SUPERVISOR
    // Uses skipTenantScope for cross-tenant lookup by email
    // ─────────────────────────────────────────────────────────────────────────
    async resetPassword(dto: ResetPasswordDto): Promise<{ message: string }> {
        const { email, role, otp, newPassword, schoolSlug, schoolId: rawSchoolId } = dto;
        const cleanEmail = email.toLowerCase().trim();

        // Resolve optional schoolId
        let filterSchoolId: any = rawSchoolId || null;
        if (schoolSlug) {
            const school = await this.schoolModel
                .findOne({ slug: schoolSlug.toLowerCase().trim() })
                .setOptions({ skipTenantScope: true });
            if (school) filterSchoolId = school._id;
        }

        const hashedPassword = await PasswordUtil.hash(newPassword);

        if (role === Role.TEACHER) {
            const query: any = { email: cleanEmail };
            if (filterSchoolId) query.schoolId = filterSchoolId;

            const teacher = await this.teacherModel
                .findOne(query)
                .select('+otp +otpExpiry')
                .setOptions({ skipTenantScope: true });

            if (!teacher) throw new NotFoundException('البريد الإلكتروني غير مسجل');
            this.validateOtp(teacher.otp, teacher.otpExpiry, otp);

            await this.teacherModel.findByIdAndUpdate(
                teacher._id,
                { $set: { password: hashedPassword }, $unset: { otp: '', otpExpiry: '' } },
                { skipTenantScope: true },
            );

        } else if (role === Role.STUDENT) {
            const query: any = { $or: [{ email: cleanEmail }, { schoolEmail: cleanEmail }] };
            if (filterSchoolId) query.schoolId = filterSchoolId;

            const student = await this.studentModel
                .findOne(query)
                .select('+otp +otpExpiry')
                .setOptions({ skipTenantScope: true });

            if (!student) throw new NotFoundException('البريد الإلكتروني غير مسجل');
            this.validateOtp(student.otp, student.otpExpiry, otp);

            await this.studentModel.findByIdAndUpdate(
                student._id,
                {
                    $set: { password: hashedPassword, hasPassword: true },
                    $unset: { otp: '', otpExpiry: '' },
                },
                { skipTenantScope: true },
            );

        } else if (
            role === 'OWNER' ||
            role === 'MANAGER' ||
            role === 'SUPERVISOR' ||
            role === 'STAFF'
        ) {
            const query: any = { email: cleanEmail };
            if (filterSchoolId) query.schoolId = filterSchoolId;

            const admin = await this.adminModel
                .findOne(query)
                .select('+otp +otpExpiry')
                .setOptions({ skipTenantScope: true });

            if (!admin) throw new NotFoundException('البريد الإلكتروني غير مسجل');
            this.validateOtp(admin.otp, admin.otpExpiry, otp);

            await this.adminModel.findByIdAndUpdate(
                admin._id,
                { $set: { password: hashedPassword }, $unset: { otp: '', otpExpiry: '' } },
                { skipTenantScope: true },
            );

        } else {
            throw new BadRequestException('دور المستخدم غير صالح');
        }

        return { message: 'تم تغيير كلمة المرور بنجاح، يمكنك تسجيل الدخول الآن' };
    }

    // ─────────────────────────────────────────────────────────────────────────
    // PRIVATE HELPERS
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Validates that a stored OTP:
     * 1. Exists (user has requested an OTP)
     * 2. Has not expired (15-minute window)
     * 3. Matches the value provided by the user
     */
    private validateOtp(
        storedOtp: string | undefined,
        storedExpiry: Date | undefined,
        providedOtp: string,
    ): void {
        if (!storedOtp || !storedExpiry) {
            throw new BadRequestException('يرجى طلب رمز التحقق أولاً');
        }
        if (new Date() > storedExpiry) {
            throw new BadRequestException('انتهت صلاحية رمز التحقق، يرجى طلب رمز جديد');
        }
        if (storedOtp !== providedOtp) {
            throw new BadRequestException('رمز التحقق غير صحيح');
        }
    }
}
