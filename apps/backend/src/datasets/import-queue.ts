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

/**
 * Import manuale: id deterministico, cosi' click ripetuti mentre un import
 * manuale e' in coda (o in corso, o in attesa di retry) restituiscono il job
 * esistente invece di accodarne un altro. Il job si rimuove a fine corsa
 * (l'esito resta in import_runs), liberando l'id. BullMQ vieta ":" negli id.
 */
export const MANUAL_IMPORT_JOB_ID = 'manual-scuole';
export const MANUAL_IMPORT_JOB_OPTIONS = { jobId: MANUAL_IMPORT_JOB_ID, removeOnComplete: true, removeOnFail: true } as const;
