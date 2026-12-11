import { Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { OBSERVATION_TIMEZONE } from '../access/observations.service.js';
import { SESSION_IDLE_MS } from '../admin/auth/admin-sessions.service.js';

/** Coda dei job di manutenzione del worker (separata dagli import). */
export const MAINTENANCE_QUEUE = 'maintenance';
/** Ogni giorno alle 04:00 Europe/Rome (dopo l'import delle 03:00). */
export const RETENTION_CRON = '0 4 * * *';
/** Retention di osservazioni e audit (spec §5.4.3). */
export const RETENTION_DAYS = 90;

const SCHEDULER_ID = 'retention';

export interface RetentionDb {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

export interface RetentionResult {
  observations: number;
  audit: number;
  sessions: number;
}

/** DELETE via TypeORM ritorna [righe, conteggio]; pg diretto un risultato con rowCount. */
function affected(result: unknown): number {
  if (Array.isArray(result) && typeof result[1] === 'number') return result[1];
  const n = (result as { rowCount?: unknown } | null)?.rowCount;
  return typeof n === 'number' ? n : 0;
}

/**
 * Pulizia giornaliera, idempotente: osservazioni con giorno (Europe/Rome) piu'
 * vecchio di 90 giorni, voci di audit oltre 90 giorni, sessioni admin scadute
 * (assoluta o per inattivita') o revocate.
 */
export class RetentionService {
  constructor(private readonly db: RetentionDb) {}

  async run(): Promise<RetentionResult> {
    const observations = affected(
      await this.db.query(`delete from access_observations where day < (now() at time zone $1)::date - $2::int`, [
        OBSERVATION_TIMEZONE,
        RETENTION_DAYS,
      ]),
    );
    const audit = affected(
      await this.db.query(`delete from admin_audit where at < now() - make_interval(days => $1::int)`, [RETENTION_DAYS]),
    );
    const sessions = affected(
      await this.db.query(
        `delete from admin_sessions
          where expires_at < now() or revoked_at is not null or last_seen_at < now() - make_interval(secs => $1::int)`,
        [SESSION_IDLE_MS / 1000],
      ),
    );
    return { observations, audit, sessions };
  }
}

export type RetentionQueue = Pick<Queue, 'upsertJobScheduler'>;

/** Registra (idempotente) il job ripetibile giornaliero della retention. */
export class RetentionScheduler implements OnApplicationBootstrap {
  constructor(
    private readonly queue: RetentionQueue,
    private readonly logError: (message: string) => void = (m) => new Logger('RetentionScheduler').error(m),
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        SCHEDULER_ID,
        { pattern: RETENTION_CRON, tz: OBSERVATION_TIMEZONE },
        { name: 'retention', opts: { removeOnComplete: { count: 30 }, removeOnFail: { count: 30 } } },
      );
    } catch (err) {
      this.logError(`retention non pianificata: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Processor BullMQ della coda di manutenzione. */
export function createRetentionProcessor(svc: Pick<RetentionService, 'run'>) {
  return async (): Promise<RetentionResult> => svc.run();
}
