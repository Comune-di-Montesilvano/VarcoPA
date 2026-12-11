import { Logger } from '@nestjs/common';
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
 * completa il job e resta registrato in import_runs. Un'eccezione inattesa da
 * `run` (es. DB non raggiungibile) non e' ritentata: UnrecoverableError, il
 * prossimo run pianificato recupera lo stato (versioni staging / run interrotti).
 */
export function createImportProcessor(
  svc: Pick<ScuoleImportService, 'run'>,
  logError: (message: string) => void = (m) => new Logger('ImportProcessor').error(m),
) {
  return async (job: ImportJob): Promise<ImportOutcome> => {
    if (!isImportJobData(job.data)) throw new UnrecoverableError('dati del job di import non validi');
    let outcome: ImportOutcome;
    try {
      outcome = await svc.run(job.data.trigger);
    } catch (err) {
      logError(`import ${job.data.dataset} interrotto da errore inatteso: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      throw new UnrecoverableError('import fallito per errore interno');
    }
    if (isRetryable(outcome)) throw new Error(outcome.error ?? 'download fallito');
    return outcome;
  };
}
