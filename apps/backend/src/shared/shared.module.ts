import { Module, type DynamicModule, type ValueProvider } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AccessRuntime } from '../access/access-runtime.js';
import { ConfigCache } from '../access/config-cache.js';
import { ObservationsService } from '../access/observations.service.js';
import { PublicKeysService } from '../access/public-keys.service.js';
import { RateLimitService } from '../access/rate-limit.service.js';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { AppSettingsService } from '../settings/app-settings.service.js';

export const BOOTSTRAP_CONFIG: unique symbol = Symbol('BOOTSTRAP_CONFIG');

export interface SharedResources {
  config: BootstrapConfig;
  dataSource: DataSource;
  /** Livello di accesso del processo api (assente nel worker). */
  access?: AccessRuntime;
}

/**
 * Risorse create una sola volta in main.ts e condivise da tutte le app Nest
 * dei listener (un pool DB per processo). Sono value provider: Nest non ne
 * gestisce il ciclo di vita, chiuderle spetta a main.ts. Nell'api il livello
 * di accesso (AccessRuntime e i suoi servizi) e' unico per processo. Il token DataSource
 * e' la classe DataSource di TypeORM (iniettabile per tipo).
 */
@Module({})
export class SharedModule {
  static forRoot({ config, dataSource, access }: SharedResources): DynamicModule {
    const providers: ValueProvider[] = [
      { provide: BOOTSTRAP_CONFIG, useValue: config },
      { provide: DataSource, useValue: dataSource },
    ];
    if (access) {
      providers.push(
        { provide: AccessRuntime, useValue: access },
        { provide: AppSettingsService, useValue: access.settings },
        { provide: ConfigCache, useValue: access.cache },
        { provide: ObservationsService, useValue: access.observations },
        { provide: RateLimitService, useValue: access.rateLimit },
        { provide: PublicKeysService, useValue: access.publicKeys },
      );
    }
    return {
      module: SharedModule,
      global: true,
      providers,
      exports: providers.map((p) => p.provide),
    };
  }
}
