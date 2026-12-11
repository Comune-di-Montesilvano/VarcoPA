import 'reflect-metadata';
import { Logger, type INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BootstrapConfigError, loadBootstrapConfig } from './config/bootstrap-config.js';
import { ENTITIES, MIGRATIONS } from './database/schema.list.js';
import { createSurfaceApp } from './http/create-surface-app.js';
import { modulesFor } from './http/surface-modules.js';
import type { SurfaceAppRole } from './http/surface.decorator.js';
import { SharedModule } from './shared/shared.module.js';
import { createCloseAll } from './shutdown.js';

const logger = new Logger('Bootstrap');

async function startApi(): Promise<void> {
  const cfg = loadBootstrapConfig(process.env);

  // Pool DB unico per processo, condiviso da tutti i listener; synchronize sempre false.
  const dataSource = await new DataSource({
    type: 'postgres',
    url: cfg.databaseUrl,
    entities: ENTITIES,
    migrations: MIGRATIONS,
    synchronize: false,
  }).initialize();
  const apps: INestApplication[] = [];
  // Unica chiusura (once-guard) per segnali e avvio fallito; non lancia mai.
  const closeAll = createCloseAll(apps, dataSource, (msg) => logger.error(msg));

  const onSignal = (signal: string) => {
    logger.log(`${signal}: arresto in corso`);
    void closeAll().then(() => process.exit(0));
  };
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  process.once('SIGINT', () => onSignal('SIGINT'));

  try {
    await dataSource.runMigrations();

    const shared = SharedModule.forRoot({ config: cfg, dataSource });
    const listeners: [SurfaceAppRole, number][] =
      cfg.ports.private === null
        ? [['public+private', cfg.ports.public]]
        : [['public', cfg.ports.public], ['private', cfg.ports.private]];
    listeners.push(['admin', cfg.ports.admin]);

    // Prima si creano tutte le app (verifica default deny), poi si apre ogni porta.
    const created: [SurfaceAppRole, number, INestApplication][] = [];
    for (const [role, port] of listeners) {
      const app = await createSurfaceApp(role, [shared, ...modulesFor(role)], cfg);
      apps.push(app);
      created.push([role, port, app]);
    }
    for (const [role, port, app] of created) {
      await app.listen(port);
      logger.log(`listener ${role} sulla porta ${port}`);
    }
  } catch (err) {
    // L'errore originale arriva a main(), che esce con 1.
    await closeAll();
    throw err;
  }
}

async function main(): Promise<void> {
  const role = process.env['ROLE']?.trim() || 'api';
  if (role === 'api') return startApi();
  if (role === 'worker') {
    // Task 9: avvio del worker.
    logger.error('worker non ancora implementato');
    process.exit(1);
  }
  logger.error(`ROLE non valido: "${role}" (atteso api|worker)`);
  process.exit(1);
}

main().catch((err: unknown) => {
  if (err instanceof BootstrapConfigError) logger.error(err.message);
  else logger.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
