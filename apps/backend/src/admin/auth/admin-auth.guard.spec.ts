import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import { Controller, ForbiddenException, Get, Post, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { ObservationsService } from '../../access/observations.service.js';
import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import { Scope, Surface } from '../../http/surface.decorator.js';
import { AdminAuthController } from './admin-auth.controller.js';
import { AdminAuthGuard } from './admin-auth.guard.js';
import type { AdminSessionsService } from './admin-sessions.service.js';

const ORIGIN = 'https://admin.example';

/** Controller che dichiara lo scope anonimo (rifiutato all'avvio; qui la sola guardia). */
@Surface('admin')
@Controller('api/admin/x')
class Sneaky {
  @Scope('admin:anonymous') @Get() read() { return 1; }
  @Scope('admin:anonymous') @Post('login') login() { return 1; }
}

function ctxFor(cls: object, handler: object, method = 'POST'): ExecutionContext {
  const req = { method, headers: { origin: ORIGIN }, originalUrl: '/api/admin/x' };
  const res = { setHeader: vi.fn() };
  return {
    getType: () => 'http',
    getClass: () => cls,
    getHandler: () => handler,
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext;
}

function guard() {
  const observations = { recordRejection: vi.fn() };
  const sessions = { resolve: vi.fn(async () => null) } as unknown as AdminSessionsService;
  const g = new AdminAuthGuard(new Reflector(), sessions, { adminOrigin: ORIGIN } as BootstrapConfig, observations as unknown as ObservationsService);
  return { g, observations };
}

describe('AdminAuthGuard: scope anonimo', () => {
  it('ammesso solo per AdminAuthController.login e .logout (identita\' della classe e del metodo)', async () => {
    const { g } = guard();
    const proto = AdminAuthController.prototype;
    await expect(g.canActivate(ctxFor(AdminAuthController, proto.login))).resolves.toBe(true);
    await expect(g.canActivate(ctxFor(AdminAuthController, proto.logout))).resolves.toBe(true);
  });

  it('su altri handler → 403 forbidden_role, anche con nome "login"', async () => {
    const { g, observations } = guard();
    await expect(g.canActivate(ctxFor(Sneaky, Sneaky.prototype.read, 'GET'))).rejects.toThrow(ForbiddenException);
    await expect(g.canActivate(ctxFor(Sneaky, Sneaky.prototype.login))).rejects.toThrow(ForbiddenException);
    expect(observations.recordRejection).toHaveBeenCalledWith(expect.anything(), 403, 'forbidden_role', 'admin');
  });
});
