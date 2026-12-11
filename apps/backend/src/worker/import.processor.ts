import { UnrecoverableError, type Job } from 'bullmq';
import type { ImportJobData } from '../datasets/import-queue.js';
import { isRetryable, type ImportOutcome, type ScuoleImportService } from '../datasets/scuole/scuole-import.service.js';

export type ImportJob = Job<ImportJobData, ImportOutcome>;

function isImportJobData(data: unknown): data is ImportJobData {
  if (typeof data !== 'object' || data === null) return false;
  const d = data as Record<string, unknown>;
  return d['dataset'] === 'scuole' && (d['trigger'] === 'cron' || d['trigger'] === 'manual');
}

/**
 * Processor BullMQ della coda di import. Lancia (BullMQ ritenta con il backoff
 * del job) solo per i download transitori; ogni altro esito, anche failed,
 * completa il job e resta registrato in import_runs.
 */
export function createImportProcessor(svc: Pick<ScuoleImportService, 'run'>) {
  return async (job: ImportJob): Promise<ImportOutcome> => {
    if (!isImportJobData(job.data)) throw new UnrecoverableError('dati del job di import non validi');
    const outcome = await svc.run(job.data.trigger);
    if (isRetryable(outcome)) throw new Error(outcome.error ?? 'download fallito');
    return outcome;
  };
}
