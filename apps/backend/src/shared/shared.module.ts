import { Module, type DynamicModule } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { BootstrapConfig } from '../config/bootstrap-config.js';

export const BOOTSTRAP_CONFIG: unique symbol = Symbol('BOOTSTRAP_CONFIG');

export interface SharedResources {
  config: BootstrapConfig;
  dataSource: DataSource;
}

/**
 * Risorse create una sola volta in main.ts e condivise da tutte le app Nest
 * dei listener (un pool DB per processo). Sono value provider: Nest non ne
 * gestisce il ciclo di vita, chiuderle spetta a main.ts. Il token DataSource
 * e' la classe DataSource di TypeORM (iniettabile per tipo).
 */
@Module({})
export class SharedModule {
  static forRoot({ config, dataSource }: SharedResources): DynamicModule {
    return {
      module: SharedModule,
      global: true,
      providers: [
        { provide: BOOTSTRAP_CONFIG, useValue: config },
        { provide: DataSource, useValue: dataSource },
      ],
      exports: [BOOTSTRAP_CONFIG, DataSource],
    };
  }
}
