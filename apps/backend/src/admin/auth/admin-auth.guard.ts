import {
  ForbiddenException,
  Inject,
  Injectable,
  Optional,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import type { ObservationKind } from '../../access/access-policy.js';
import { ObservationsService } from '../../access/observations.service.js';
import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import { SCOPE_METADATA } from '../../http/surface.decorator.js';
import { BOOTSTRAP_CONFIG } from '../../shared/shared.module.js';
import type { AdminRole } from './admin-principal.js';
import { readSessionCookie } from './admin-cookie.js';
import { AdminAuthController } from './admin-auth.controller.js';
import { ADMIN_SCOPES } from './admin-scopes.js';
import { AdminSessionsService } from './admin-sessions.service.js';

const ROLES_FOR_SCOPE: Readonly<Record<string, readonly AdminRole[]>> = {
  [ADMIN_SCOPES.read]: ['admin', 'viewer'],
  [ADMIN_SCOPES.write]: ['admin'],
};

const SAFE_METHODS: readonly string[] = ['GET', 'HEAD'];

/**
 * Guardia globale del listener admin (APP_GUARD di AdminAuthModule), in ordine:
 * 1. ogni mutazione (metodo diverso da GET/HEAD) richiede `Origin` uguale ad
 *    ADMIN_ORIGIN, login compreso (CSRF; il cookie e' gia' SameSite=Strict);
 * 2. scope sconosciuto → 403 (default deny);
 * 3. salvo lo scope anonimo, sessione valida dal cookie `vpa_admin` (401);
 * 4. ruolo ammesso per lo scope: il viewer solo `admin:read` (403).
 * Ogni rifiuto e' registrato come osservazione admin (spec §5.4.2-bis).
 * Tutte le risposte admin sono `Cache-Control: no-store`.
 */
@Injectable()
export class AdminAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: AdminSessionsService,
    @Inject(BOOTSTRAP_CONFIG) private readonly cfg: BootstrapConfig,
    @Optional() private readonly observations?: ObservationsService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== 'http') return false;
    const req = ctx.switchToHttp().getRequest<Request>();
    ctx.switchToHttp().getResponse<Response>().setHeader('Cache-Control', 'no-store');

    if (!SAFE_METHODS.includes(req.method) && req.headers.origin !== this.cfg.adminOrigin) {
      this.reject(req, 403, 'origin_not_allowed');
      throw new ForbiddenException();
    }

    const scope: unknown = this.reflector.getAllAndOverride(SCOPE_METADATA, [ctx.getHandler(), ctx.getClass()]);
    if (scope === ADMIN_SCOPES.anonymous) {
      // Difesa in profondita' (oltre al controllo all'avvio): solo login e logout.
      if (isAnonymousHandler(ctx)) return true;
      this.reject(req, 403, 'forbidden_role');
      throw new ForbiddenException();
    }
    const allowed = typeof scope === 'string' ? ROLES_FOR_SCOPE[scope] : undefined;
    if (!allowed) {
      this.reject(req, 403, 'forbidden_role');
      throw new ForbiddenException();
    }

    const token = readSessionCookie(req);
    const principal = token === undefined ? null : await this.sessions.resolve(token);
    if (!principal || token === undefined) {
      this.reject(req, 401, token === undefined ? 'no_key' : 'unknown_key');
      throw new UnauthorizedException();
    }
    if (!allowed.includes(principal.role)) {
      this.reject(req, 403, 'forbidden_role');
      throw new ForbiddenException();
    }
    req.adminPrincipal = principal;
    req.adminSessionToken = token;
    return true;
  }

  private reject(req: Request, status: number, kind: ObservationKind): void {
    this.observations?.recordRejection(req, status, kind, 'admin');
  }
}

/** Identita' (non nome) di classe e handler: solo AdminAuthController.login/logout. */
function isAnonymousHandler(ctx: ExecutionContext): boolean {
  const proto = AdminAuthController.prototype as unknown as Record<string, unknown>;
  const handler: unknown = ctx.getHandler();
  return ctx.getClass() === AdminAuthController && (handler === proto['login'] || handler === proto['logout']);
}
