import {
  Inject,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type Provider,
} from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { SecretBox } from '../crypto/secret-box.js';
import { DatasetVersionsService } from '../datasets/dataset-versions.service.js';
import { IMPORT_QUEUE, type ImportJobData } from '../datasets/import-queue.js';
import { ScuoleImportService, type ImportOutcome } from '../datasets/scuole/scuole-import.service.js';
import { AppSetting } from '../settings/app-setting.entity.js';
import { AppSettingsService } from '../settings/app-settings.service.js';
import { BOOTSTRAP_CONFIG } from '../shared/shared.module.js';
import { createImportProcessor } from './import.processor.js';
import { ImportScheduler } from './import.scheduler.js';
import {
  createRetentionProcessor,
  MAINTENANCE_QUEUE,
  RetentionScheduler,
  RetentionService,
  type RetentionResult,
} from './retention.js';

export const REDIS_CONNECTIONS: unique symbol = Symbol('REDIS_CONNECTIONS');
export const IMPORT_QUEUE_TOKEN: unique symbol = Symbol('IMPORT_QUEUE');
export const MAINTENANCE_QUEUE_TOKEN: unique symbol = Symbol('MAINTENANCE_QUEUE');

/** Connessioni Redis del worker; chiuse per ultime (dopo worker, coda e scheduler). */
export class RedisConnections implements OnApplicationShutdown {
  /** BullMQ richiede maxRetriesPerRequest null sulle connessioni bloccanti. */
  readonly bull: Redis;
  readonly subscriber: Redis;

  constructor(url: string) {
    this.bull = new Redis(url, { maxRetriesPerRequest: null });
    this.subscriber = new Redis(url, { maxRetriesPerRequest: null });
    // Senza listener 'error' ioredis stampa "Unhandled error event"; si riconnette da solo.
    const logger = new Logger('Redis');
    this.bull.on('error', (err: Error) => logger.error(`connessione BullMQ: ${err.message}`));
    this.subscriber.on('error', (err: Error) => logger.error(`connessione subscriber: ${err.message}`));
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.allSettled([this.bull.quit(), this.subscriber.quit()]);
  }
}

/** Consumer BullMQ della coda di import: un job alla volta. */
export class ImportWorkerHost implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('ImportWorker');
  private worker: Worker<ImportJobData, ImportOutcome> | undefined;

  constructor(
    @Inject(REDIS_CONNECTIONS) private readonly redis: RedisConnections,
    @Inject(IMPORT_QUEUE_TOKEN) private readonly queue: Queue<ImportJobData>,
    @Inject(ScuoleImportService) private readonly importer: ScuoleImportService,
  ) {}

  onApplicationBootstrap(): void {
    this.worker = new Worker<ImportJobData, ImportOutcome>(IMPORT_QUEUE, createImportProcessor(this.importer), {
      connection: this.redis.bull,
      concurrency: 1,
    });
    this.worker.on('completed', (job, o) =>
      this.logger.log(`job ${job.id}: import ${o.status}${o.error ? ` (${o.error})` : ''}, righe ${o.rows}`),
    );
    this.worker.on('failed', (job, err) =>
      this.logger.warn(`job ${job?.id ?? '?'}: tentativo ${job?.attemptsMade ?? '?'} fallito: ${err.message}`),
    );
    this.worker.on('error', (err) => this.logger.error(`worker BullMQ: ${err.message}`));
    this.logger.log(`consumer della coda ${IMPORT_QUEUE} avviato`);
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled([this.worker?.close(), this.queue.close()]);
  }
}

/** Consumer della coda di manutenzione (retention giornaliera). */
export class MaintenanceWorkerHost implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('MaintenanceWorker');
  private worker: Worker<unknown, RetentionResult> | undefined;

  constructor(
    @Inject(REDIS_CONNECTIONS) private readonly redis: RedisConnections,
    @Inject(MAINTENANCE_QUEUE_TOKEN) private readonly queue: Queue,
    @Inject(RetentionService) private readonly retention: RetentionService,
  ) {}

  onApplicationBootstrap(): void {
    this.worker = new Worker<unknown, RetentionResult>(MAINTENANCE_QUEUE, createRetentionProcessor(this.retention), {
      connection: this.redis.bull,
      concurrency: 1,
    });
    this.worker.on('completed', (job, r) =>
      this.logger.log(`job ${job.id}: retention, cancellate ${r.observations} osservazioni, ${r.audit} audit, ${r.sessions} sessioni`),
    );
    this.worker.on('failed', (job, err) => this.logger.warn(`job ${job?.id ?? '?'}: retention fallita: ${err.message}`));
    this.worker.on('error', (err) => this.logger.error(`worker BullMQ: ${err.message}`));
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled([this.worker?.close(), this.queue.close()]);
  }
}

const providers: Provider[] = [
  {
    provide: REDIS_CONNECTIONS,
    inject: [BOOTSTRAP_CONFIG],
    useFactory: (cfg: BootstrapConfig) => new RedisConnections(cfg.redisUrl),
  },
  {
    provide: IMPORT_QUEUE_TOKEN,
    inject: [REDIS_CONNECTIONS],
    useFactory: (redis: RedisConnections) => new Queue<ImportJobData>(IMPORT_QUEUE, { connection: redis.bull }),
  },
  {
    provide: AppSettingsService,
    inject: [BOOTSTRAP_CONFIG, DataSource],
    useFactory: (cfg: BootstrapConfig, ds: DataSource) =>
      new AppSettingsService(ds.getRepository(AppSetting), new SecretBox(cfg.encryption.keys, cfg.encryption.activeKid)),
  },
  {
    provide: DatasetVersionsService,
    inject: [DataSource],
    useFactory: (ds: DataSource) => new DatasetVersionsService(ds),
  },
  {
    provide: ScuoleImportService,
    inject: [BOOTSTRAP_CONFIG, DataSource, DatasetVersionsService, AppSettingsService],
    useFactory: (cfg: BootstrapConfig, ds: DataSource, versions: DatasetVersionsService, settings: AppSettingsService) =>
      new ScuoleImportService(ds, versions, settings, { internalAllow: cfg.egressInternalAllow }),
  },
  {
    provide: ImportScheduler,
    inject: [IMPORT_QUEUE_TOKEN, DataSource, REDIS_CONNECTIONS],
    useFactory: (queue: Queue<ImportJobData>, ds: DataSource, redis: RedisConnections) => {
      const logger = new Logger('ImportScheduler');
      return new ImportScheduler(queue, ds, redis.subscriber, (msg) => logger.error(msg));
    },
  },
  ImportWorkerHost,
  {
    provide: MAINTENANCE_QUEUE_TOKEN,
    inject: [REDIS_CONNECTIONS],
    useFactory: (redis: RedisConnections) => new Queue(MAINTENANCE_QUEUE, { connection: redis.bull }),
  },
  { provide: RetentionService, inject: [DataSource], useFactory: (ds: DataSource) => new RetentionService(ds) },
  {
    provide: RetentionScheduler,
    inject: [MAINTENANCE_QUEUE_TOKEN],
    useFactory: (queue: Queue) => new RetentionScheduler(queue),
  },
  MaintenanceWorkerHost,
];

/** Modulo del processo worker (ROLE=worker): import pianificati e manuali, retention giornaliera. */
@Module({ providers })
export class WorkerModule {}
