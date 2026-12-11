import { describe, expect, it, vi } from 'vitest';
import { RETENTION_CRON, RETENTION_DAYS, RetentionScheduler, createRetentionProcessor } from './retention.js';

describe('RetentionScheduler', () => {
  it('registra il job giornaliero alle 04:00 Europe/Rome', async () => {
    const upsertJobScheduler = vi.fn().mockResolvedValue(undefined);
    await new RetentionScheduler({ upsertJobScheduler }).onApplicationBootstrap();
    expect(RETENTION_CRON).toBe('0 4 * * *');
    expect(RETENTION_DAYS).toBe(90);
    expect(upsertJobScheduler).toHaveBeenCalledWith(
      'retention',
      { pattern: '0 4 * * *', tz: 'Europe/Rome' },
      expect.objectContaining({ name: 'retention' }),
    );
  });

  it('un errore di registrazione e\' registrato, non fa cadere il worker', async () => {
    const logError = vi.fn();
    const sched = new RetentionScheduler({ upsertJobScheduler: vi.fn().mockRejectedValue(new Error('redis giu')) }, logError);
    await expect(sched.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('redis giu'));
  });
});

describe('createRetentionProcessor', () => {
  it('esegue la pulizia e ne ritorna l\'esito', async () => {
    const run = vi.fn().mockResolvedValue({ observations: 1, audit: 2, sessions: 3 });
    await expect(createRetentionProcessor({ run })()).resolves.toEqual({ observations: 1, audit: 2, sessions: 3 });
    expect(run).toHaveBeenCalledOnce();
  });
});
