import { describe, it, expect, vi } from 'vitest';
import { UnrecoverableError } from 'bullmq';
import type { ImportOutcome } from '../datasets/scuole/scuole-import.service.js';
import { createImportProcessor, type ImportJob } from './import.processor.js';

const outcome = (o: Partial<ImportOutcome>): ImportOutcome => ({
  status: 'succeeded',
  runId: 'r',
  versionId: 'v',
  rows: 1,
  ...o,
});
const job = (data: unknown): ImportJob => ({ data }) as ImportJob;

describe('createImportProcessor', () => {
  it('esegue il run col trigger del job e ritorna l\'esito', async () => {
    const run = vi.fn(async () => outcome({}));
    const res = await createImportProcessor({ run })(job({ dataset: 'scuole', trigger: 'cron' }));
    expect(run).toHaveBeenCalledWith('cron');
    expect(res.status).toBe('succeeded');
  });

  it('lancia (BullMQ ritenta) sui download ritentabili', async () => {
    const run = vi.fn(async () =>
      outcome({ status: 'failed', versionId: null, errorKind: 'download', errorReason: 'network', error: 'down' }),
    );
    await expect(createImportProcessor({ run })(job({ dataset: 'scuole', trigger: 'cron' }))).rejects.toThrow('down');
  });

  it('completa il job con esito failed sugli errori non ritentabili', async () => {
    for (const o of [
      outcome({ status: 'failed', errorKind: 'format', error: 'x' }),
      outcome({ status: 'failed', errorKind: 'download', errorReason: 'redirect', error: 'x' }),
      outcome({ status: 'failed', errorKind: 'locked', error: 'import già in corso' }),
    ]) {
      const res = await createImportProcessor({ run: async () => o })(job({ dataset: 'scuole', trigger: 'manual' }));
      expect(res).toBe(o);
    }
  });

  it('dati del job non validi: errore non ritentabile', async () => {
    const run = vi.fn();
    for (const data of [{ dataset: 'altro', trigger: 'cron' }, { dataset: 'scuole', trigger: 'boh' }, null]) {
      await expect(createImportProcessor({ run })(job(data))).rejects.toBeInstanceOf(UnrecoverableError);
    }
    expect(run).not.toHaveBeenCalled();
  });
});
