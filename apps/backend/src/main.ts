import 'reflect-metadata';
import { Logger, type INestApplication, type INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { createAccessRuntime } from './access/access-runtime.js';
import { AuthModeLockError, assertAuthModeAllowed } from './admin/auth/auth-mode-lock.js';
import { BootstrapConfigError, loadBootstrapConfig, type BootstrapConfig } from './config/bootstrap-config.js';
import { runMigrationsLocked } from './database/run-migrations.js';
import { ENTITIES, MIGRATIONS } from './database/schema.list.js';
import { createSurfaceApp } from './http/create-surface-app.js';
import { modulesFor } from './http/surface-modules.js';
import { ldapReport } from './admin/auth/ldap-report.js';
import { trustedProxyReport } from './http/trusted-proxy-report.js';
import type { SurfaceAppRole } from './http/surface.decorator.js';
import { SharedModule } from './shared/shared.module.js';
import { createCloseAll } from './shutdown.js';
import { WorkerModule } from './worker/worker.module.js';

const logger = new Logger('Bootstrap');

/**
 * Pool DB unico per processo (synchronize sempre false), migrazioni serializzate
 * tra processi, chiusura unica (once-guard) per segnali e avvio fallito.
 * `start` crea le app Nest e le aggiunge ad `apps`; se lancia, tutto viene chiuso.
 */
async function bootProcess(
  start: (
    cfg: BootstrapConfig,
    dataSource: DataSource,
    apps: INestApplicationContext[],
    afterApps: { close(): Promise<void> }[],
  ) => Promise<void>,
): Promise<void> {
  const cfg = loadBootstrapConfig(process.env);

  const dataSource = await new DataSource({
    type: 'postgres',
    url: cfg.databaseUrl,
    entities: ENTITIES,
    migrations: MIGRATIONS,
    synchronize: false,
  }).initialize();
  const apps: INestApplicationContext[] = [];
  const afterApps: { close(): Promise<void> }[] = [];
  // Unica chiusura (once-guard) per segnali e avvio fallito; non lancia mai.
  const closeAll = createCloseAll(apps, dataSource, (msg) => logger.error(msg), afterApps);

  const onSignal = (signal: string) => {
    logger.log(`${signal}: arresto in corso`);
    void closeAll().then(() => process.exit(0));
  };
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  process.once('SIGINT', () => onSignal('SIGINT'));

  try {
    await runMigrationsLocked(dataSource);
    await start(cfg, dataSource, apps, afterApps);
  } catch (err) {
    // L'errore originale arriva a main(), che esce con 1.
    await closeAll();
    throw err;
  }
}

function startApi(): Promise<void> {
  return bootProcess(async (cfg, dataSource, apps, afterApps) => {
    for (const line of [...trustedProxyReport(cfg), ...ldapReport(cfg.ldap)]) logger[line.level](line.message);
    // Livello di accesso unico per processo; chiuso dopo i listener e prima del
    // pool DB, cosi' le osservazioni rimaste vengono scritte.
    const access = createAccessRuntime(cfg, dataSource);
    afterApps.push(access);
    await access.start();
    // Mock LDAP rifiutato se l'istanza ha gia' visto un login LDAP reale (o in production).
    await assertAuthModeAllowed(cfg, access.settings);
    const shared = SharedModule.forRoot({ config: cfg, dataSource, access });
    const listeners: [SurfaceAppRole, number][] =
      cfg.ports.private === null
        ? [['public+private', cfg.ports.public]]
        : [['public', cfg.ports.public], ['private', cfg.ports.private]];
    listeners.push(['admin', cfg.ports.admin]);

    // Prima si creano tutte le app (verifica default deny), poi si apre ogni porta.
    const created: [SurfaceAppRole, number, INestApplication][] = [];
    for (const [role, port] of listeners) {
      const servesPublic = role === 'public' || role === 'public+private';
      const app = await createSurfaceApp(role, [shared, ...modulesFor(role)], cfg, {
        onReject: access.onReject(role),
        middleware: servesPublic ? [access.publicMiddleware()] : [],
      });
      apps.push(app);
      created.push([role, port, app]);
    }
    for (const [role, port, app] of created) {
      await app.listen(port);
      logger.log(`listener ${role} sulla porta ${port}`);
    }
  });
}

/** Worker: contesto Nest senza listener HTTP; import pianificati e manuali. */
function startWorker(): Promise<void> {
  return bootProcess(async (cfg, dataSource, apps) => {
    const app = await NestFactory.createApplicationContext(
      { module: class WorkerRootModule {}, imports: [SharedModule.forRoot({ config: cfg, dataSource }), WorkerModule] },
      // abortOnError false: l'errore di avvio arriva a bootProcess, che chiude tutto.
      { logger: ['log', 'warn', 'error'], abortOnError: false },
    );
    apps.push(app);
    logger.log('worker avviato');
  });
}

async function main(): Promise<void> {
  const role = process.env['ROLE']?.trim() || 'api';
  if (role === 'api') return startApi();
  if (role === 'worker') return startWorker();
  logger.error(`ROLE non valido: "${role}" (atteso api|worker)`);
  process.exit(1);
}

main().catch((err: unknown) => {
  if (err instanceof BootstrapConfigError || err instanceof AuthModeLockError) logger.error(err.message);
  else logger.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
