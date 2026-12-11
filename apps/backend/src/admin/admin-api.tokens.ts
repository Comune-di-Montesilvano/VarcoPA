import { Logger, type OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type { AccessPublisher } from '../access/public-keys.service.js';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { IMPORT_QUEUE, type ImportJobData } from '../datasets/import-queue.js';

/** Sottoinsieme di Queue (BullMQ) usato per l'import manuale. */
export interface AdminImportQueue {
  add(name: string, data: ImportJobData, opts: object): Promise<{ id?: string | undefined }>;
}

export const ADMIN_PUBLISHER: unique symbol = Symbol('varcopa:admin-publisher');

export interface AdminApiOptions {
  /** Coda di import (test); default: Queue BullMQ su REDIS_URL, creata al primo uso. */
  importQueue?: (cfg: BootstrapConfig) => AdminImportQueue;
  /** Publisher Redis (test); default: AccessRuntime.publish (best-effort). */
  publisher?: AccessPublisher;
}

/**
 * Coda di import dell'api, creata al primo import manuale (nessuna connessione
 * Redis finche' non serve) e chiusa alla chiusura dell'app admin.
 */
export class ImportQueueHolder implements OnModuleDestroy {
  private queue: AdminImportQueue | undefined;
  private close: (() => Promise<void>) | undefined;

  constructor(
    private readonly cfg: BootstrapConfig,
    private readonly factory?: (cfg: BootstrapConfig) => AdminImportQueue,
  ) {}

  get(): AdminImportQueue {
    if (this.queue) return this.queue;
    if (this.factory) return (this.queue = this.factory(this.cfg));
    const logger = new Logger('AdminImportQueue');
    // Niente coda offline: con Redis giu' l'accodamento fallisce subito (503), non resta appeso.
    const connection = new Redis(this.cfg.redisUrl, { enableOfflineQueue: false, maxRetriesPerRequest: 1 });
    connection.on('error', (err: Error) => logger.error(`connessione Redis: ${err.message}`));
    const queue = new Queue<ImportJobData>(IMPORT_QUEUE, { connection });
    queue.on('error', (err: Error) => logger.error(`coda ${IMPORT_QUEUE}: ${err.message}`));
    this.close = async () => {
      await Promise.allSettled([queue.close()]);
      connection.disconnect();
    };
    this.queue = queue as unknown as AdminImportQueue;
    return this.queue;
  }

  async onModuleDestroy(): Promise<void> {
    await this.close?.();
  }
}

