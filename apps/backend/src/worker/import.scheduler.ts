import { Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  IMPORT_JOB_OPTIONS,
  IMPORT_TIMEZONE,
  SETTINGS_CHANGED_CHANNEL,
  type ImportJobData,
} from '../datasets/import-queue.js';

export type SchedulerQueue = Pick<Queue<ImportJobData>, 'upsertJobScheduler' | 'removeJobScheduler'>;

/** Sottoinsieme di un client ioredis in modalita' subscriber. */
export interface SchedulerSubscriber {
  subscribe(...channels: string[]): Promise<unknown>;
  unsubscribe(...channels: string[]): Promise<unknown>;
  on(event: 'message', listener: (channel: string, message: string) => void): unknown;
}

export interface SchedulerDb {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

const SCHEDULER_ID = 'scuole';

/**
 * Pianificazione dell'import: legge `dataset_sources.cron` all'avvio del
 * worker e a ogni evento Redis `settings:changed`, e registra (o rimuove, se
 * la sorgente e' disabilitata) il job ripetibile BullMQ.
 */
export class ImportScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('ImportScheduler');
  private syncing: Promise<void> = Promise.resolve();

  constructor(
    private readonly queue: SchedulerQueue,
    private readonly db: SchedulerDb,
    private readonly subscriber: SchedulerSubscriber,
    private readonly logError: (message: string) => void,
  ) {}

  async sync(): Promise<void> {
    const rows = (await this.db.query('select cron, enabled from dataset_sources where dataset = $1', [
      SCHEDULER_ID,
    ])) as { cron: string; enabled: boolean }[];
    const source = rows[0];
    if (source === undefined || !source.enabled) {
      await this.queue.removeJobScheduler(SCHEDULER_ID);
      this.logger.log('import scuole non pianificato (sorgente assente o disabilitata)');
      return;
    }
    await this.queue.upsertJobScheduler(
      SCHEDULER_ID,
      { pattern: source.cron, tz: IMPORT_TIMEZONE },
      { name: 'import', data: { dataset: 'scuole', trigger: 'cron' }, opts: IMPORT_JOB_OPTIONS },
    );
    this.logger.log(`import scuole pianificato: "${source.cron}" (${IMPORT_TIMEZONE})`);
  }

  /** Sincronizzazioni serializzate; un errore (es. cron non valido) e' registrato, non fa cadere il worker. */
  private resync(): Promise<void> {
    this.syncing = this.syncing.then(() =>
      this.sync().catch((err: unknown) =>
        this.logError(`pianificazione import non aggiornata: ${err instanceof Error ? err.message : String(err)}`),
      ),
    );
    return this.syncing;
  }

  async onApplicationBootstrap(): Promise<void> {
    this.subscriber.on('message', (channel) => {
      if (channel === SETTINGS_CHANGED_CHANNEL) void this.resync();
    });
    await this.subscriber.subscribe(SETTINGS_CHANGED_CHANNEL);
    await this.resync();
  }

  async onModuleDestroy(): Promise<void> {
    await this.subscriber.unsubscribe(SETTINGS_CHANGED_CHANNEL).catch(() => undefined);
  }
}
