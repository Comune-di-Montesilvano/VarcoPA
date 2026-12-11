import { Module, type DynamicModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { DataSource } from 'typeorm';
import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import { BOOTSTRAP_CONFIG } from '../../shared/shared.module.js';
import { AdminAuditService } from '../audit/admin-audit.service.js';
import { AdminAuthController, LOGIN_OPTIONS, type LoginOptions } from './admin-auth.controller.js';
import { AdminAuthGuard } from './admin-auth.guard.js';
import { AdminSessionsService } from './admin-sessions.service.js';
import { LdapService } from './ldap.service.js';

const DEFAULT_LOGIN_FAILURE_FLOOR_MS = 500;

/**
 * Autenticazione del listener admin: login LDAP, sessioni, audit e la guardia
 * globale (APP_GUARD) che protegge ogni route dell'app admin. Richiede
 * SharedModule con il livello di accesso (processo api).
 */
@Module({})
export class AdminAuthModule {
  static register(options: Partial<LoginOptions> = {}): DynamicModule {
    const login: LoginOptions = { loginFailureFloorMs: options.loginFailureFloorMs ?? DEFAULT_LOGIN_FAILURE_FLOOR_MS };
    return {
      module: AdminAuthModule,
      controllers: [AdminAuthController],
      providers: [
        { provide: LOGIN_OPTIONS, useValue: login },
        { provide: LdapService, useFactory: (cfg: BootstrapConfig) => new LdapService(cfg.ldap), inject: [BOOTSTRAP_CONFIG] },
        {
          provide: AdminSessionsService,
          useFactory: (ds: DataSource, cfg: BootstrapConfig) => new AdminSessionsService(ds, cfg.sessionKey),
          inject: [DataSource, BOOTSTRAP_CONFIG],
        },
        { provide: AdminAuditService, useFactory: (ds: DataSource) => new AdminAuditService(ds), inject: [DataSource] },
        { provide: APP_GUARD, useClass: AdminAuthGuard },
      ],
      exports: [AdminSessionsService, AdminAuditService],
    };
  }
}
