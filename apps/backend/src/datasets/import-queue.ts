/**
 * Contratto della coda di import condiviso tra worker (consumer, scheduler) e
 * api (Task 14: import manuale da admin). Nessuna dipendenza da bullmq qui.
 */
export const IMPORT_QUEUE = 'dataset-import';

/** Canale Redis pub/sub su cui l'admin notifica modifiche a sorgenti/impostazioni. */
export const SETTINGS_CHANGED_CHANNEL = 'settings:changed';

export const IMPORT_TIMEZONE = 'Europe/Rome';

export type ImportTrigger = 'cron' | 'manual';

export interface ImportJobData {
  dataset: 'scuole';
  trigger: ImportTrigger;
}

/**
 * Download fallito (rete, timeout, HTTP non 2xx): 4 tentativi totali con
 * backoff 15, 30, 60 minuti. Gli errori non ritentabili completano il job.
 */
export const IMPORT_JOB_OPTIONS = {
  attempts: 4,
  backoff: { type: 'exponential', delay: 15 * 60_000 },
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 100 },
} as const;
