import {
  HttpException,
  Injectable,
  Module,
  Optional,
  type CallHandler,
  type DynamicModule,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import type { Request } from 'express';
import { catchError, throwError, type Observable } from 'rxjs';
import { DataSource } from 'typeorm';
import { AccessRuntime } from '../access/access-runtime.js';
import { ObservationsService } from '../access/observations.service.js';
import type { AccessPublisher } from '../access/public-keys.service.js';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { DatasetVersionsService } from '../datasets/dataset-versions.service.js';
import { BOOTSTRAP_CONFIG } from '../shared/shared.module.js';
import { AccessController } from './access.controller.js';
import { ADMIN_PUBLISHER, ImportQueueHolder, type AdminApiOptions } from './admin-api.tokens.js';
import { AdminAuditService } from './audit/admin-audit.service.js';
import { adminValidationPipe } from './admin-validation.js';
import { AuditController } from './audit.controller.js';
import { AdminAuthController } from './auth/admin-auth.controller.js';
import { DashboardController } from './dashboard.controller.js';
import { ImportsController } from './imports.controller.js';
import { LegacyController } from './legacy.controller.js';
import { PublicKeysController } from './public-keys.controller.js';
import { SourcesController } from './sources.controller.js';

/**
 * Ogni 400 delle route admin (DTO non valido, input rifiutato da un servizio)
 * e' registrato come osservazione admin `bad_request` (spec §5.4.2-bis). Il
 * login registra gia' i propri rifiuti.
 */
@Injectable()
export class AdminBadRequestInterceptor implements NestInterceptor {
  constructor(@Optional() private readonly observations?: ObservationsService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((err: unknown) => {
        if (err instanceof HttpException && err.getStatus() === 400 && ctx.getClass() !== AdminAuthController) {
          this.observations?.recordRejection(ctx.switchToHttp().getRequest<Request>(), 400, 'bad_request', 'admin');
        }
        return throwError(() => err);
      }),
    );
  }
}

/**
 * API del listener admin (spec §5.4.6): sorgenti, import, chiavi pubbliche,
 * modalita' di accesso, osservazioni, client legacy, audit, dashboard.
 * Richiede AdminAuthModule (guardia globale) e SharedModule con il livello di
 * accesso. La ValidationPipe globale vale solo per l'app admin.
 */
@Module({})
export class AdminApiModule {
  static register(options: AdminApiOptions = {}): DynamicModule {
    return {
      module: AdminApiModule,
      controllers: [
        SourcesController,
        ImportsController,
        PublicKeysController,
        AccessController,
        LegacyController,
        AuditController,
        DashboardController,
      ],
      providers: [
        { provide: APP_PIPE, useFactory: adminValidationPipe },
        { provide: APP_INTERCEPTOR, useClass: AdminBadRequestInterceptor },
        { provide: DatasetVersionsService, useFactory: (ds: DataSource) => new DatasetVersionsService(ds), inject: [DataSource] },
        { provide: AdminAuditService, useFactory: (ds: DataSource) => new AdminAuditService(ds), inject: [DataSource] },
        {
          provide: ImportQueueHolder,
          useFactory: (cfg: BootstrapConfig) => new ImportQueueHolder(cfg, options.importQueue),
          inject: [BOOTSTRAP_CONFIG],
        },
        {
          provide: ADMIN_PUBLISHER,
          useFactory: (runtime: AccessRuntime): AccessPublisher => options.publisher ?? runtime,
          inject: [AccessRuntime],
        },
      ],
    };
  }
}

export type { AdminApiOptions, AdminImportQueue } from './admin-api.tokens.js';
