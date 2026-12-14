import 'reflect-metadata';
import { ExecutionContext, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { Role } from '../auth/enums/role.enum';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CaslAbilityFactory } from '../casl/casl-ability.factory';
import { AbilitiesGuard } from '../casl/guards/abilities.guard';
import { CurriculumController } from './curriculum.controller';

const WRITE_METHODS = new Set<number>([
  RequestMethod.POST,
  RequestMethod.PATCH,
  RequestMethod.DELETE,
]);

describe('CurriculumController role & guard authorization', () => {
  const classRoles: Role[] = Reflect.getMetadata(ROLES_KEY, CurriculumController) ?? [];

  const writeHandlers = Object.getOwnPropertyNames(CurriculumController.prototype)
    .filter((name) => name !== 'constructor')
    .map((name) => ({
      name,
      handler: (
        CurriculumController.prototype as unknown as Record<string, (...args: never[]) => unknown>
      )[name],
    }))
    .filter(({ handler }) => {
      const method = Reflect.getMetadata(METHOD_METADATA, handler);
      return WRITE_METHODS.has(method);
    });

  it('finds all 8 write handlers on CurriculumController', () => {
    expect(writeHandlers.map((h) => h.name).sort()).toEqual([
      'createLesson',
      'createLessonsBulk',
      'createUnit',
      'deleteLesson',
      'deleteUnit',
      'import',
      'updateLesson',
      'updateUnit',
    ]);
  });

  it.each(writeHandlers.map((h) => [h.name, h.handler] as const))(
    '%s allows SUPERVISOR, OWNER and MANAGER and excludes TEACHER and STUDENT',
    (_name, handler) => {
      const roles: Role[] = Reflect.getMetadata(ROLES_KEY, handler) ?? classRoles;
      expect(roles).toEqual(
        expect.arrayContaining([Role.SUPERVISOR, Role.OWNER, Role.MANAGER]),
      );
      expect(roles).not.toContain(Role.TEACHER);
      expect(roles).not.toContain(Role.STUDENT);
    },
  );

  describe('guard-level check on POST /curriculum/units', () => {
    const reflector = new Reflector();
    const rolesGuard = new RolesGuard(reflector);
    const abilitiesGuard = new AbilitiesGuard(reflector, new CaslAbilityFactory());

    const contextFor = (user: { role: Role; permissions?: string[] }): ExecutionContext =>
      ({
        getHandler: () => CurriculumController.prototype.createUnit,
        getClass: () => CurriculumController,
        switchToHttp: () => ({
          getRequest: () => ({ user }),
        }),
      }) as unknown as ExecutionContext;

    it('allows SUPERVISOR with permissions ["*"] through RolesGuard and AbilitiesGuard', async () => {
      const ctx = contextFor({ role: Role.SUPERVISOR, permissions: ['*'] });
      expect(rolesGuard.canActivate(ctx)).toBe(true);
      await expect(abilitiesGuard.canActivate(ctx)).resolves.toBe(true);
    });

    it('refuses TEACHER on POST /curriculum/units', () => {
      const ctx = contextFor({ role: Role.TEACHER, permissions: ['curriculum.read'] });
      expect(rolesGuard.canActivate(ctx)).toBe(false);
    });
  });
});
