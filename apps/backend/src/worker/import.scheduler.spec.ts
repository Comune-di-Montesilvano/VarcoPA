import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { IMPORT_JOB_OPTIONS, IMPORT_QUEUE, SETTINGS_CHANGED_CHANNEL } from '../datasets/import-queue.js';
import { ImportScheduler, type SchedulerDb, type SchedulerQueue, type SchedulerSubscriber } from './import.scheduler.js';

class FakeSubscriber extends EventEmitter implements SchedulerSubscriber {
  subscribe = vi.fn(async (..._channels: string[]) => 1);
  unsubscribe = vi.fn(async () => 0);
}

describe('ImportScheduler', () => {
  let queue: { upsertJobScheduler: ReturnType<typeof vi.fn>; removeJobScheduler: ReturnType<typeof vi.fn> };
  let source: { cron: string; enabled: boolean } | undefined;
  let ds: { query: ReturnType<typeof vi.fn> };
  let sub: FakeSubscriber;
  let scheduler: ImportScheduler;
  const logError = vi.fn();

  beforeEach(() => {
    queue = { upsertJobScheduler: vi.fn(async () => ({})), removeJobScheduler: vi.fn(async () => true) };
    source = { cron: '0 3 * * *', enabled: true };
    ds = { query: vi.fn(async () => (source ? [source] : [])) };
    sub = new FakeSubscriber();
    logError.mockReset();
    scheduler = new ImportScheduler(queue as unknown as SchedulerQueue, ds as unknown as SchedulerDb, sub, logError);
  });

  it('la coda si chiama dataset-import', () => expect(IMPORT_QUEUE).toBe('dataset-import'));

  it('scheduler registra il cron della sorgente', async () => {
    await scheduler.sync();
    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      'scuole',
      { pattern: '0 3 * * *', tz: 'Europe/Rome' },
      expect.anything(),
    );
  });

  it('il template del job porta dati e opzioni di retry', async () => {
    await scheduler.sync();
    const template = queue.upsertJobScheduler.mock.calls[0]![2];
    expect(template).toEqual({ name: 'import', data: { dataset: 'scuole', trigger: 'cron' }, opts: IMPORT_JOB_OPTIONS });
    expect(IMPORT_JOB_OPTIONS).toMatchObject({ attempts: 4, backoff: { type: 'exponential', delay: 15 * 60_000 } });
  });

  it('usa il cron aggiornato', async () => {
    source = { cron: '30 4 * * 1', enabled: true };
    await scheduler.sync();
    expect(queue.upsertJobScheduler.mock.calls[0]![1]).toEqual({ pattern: '30 4 * * 1', tz: 'Europe/Rome' });
  });

  it('sorgente disabilitata o assente: rimuove la pianificazione', async () => {
    source = { cron: '0 3 * * *', enabled: false };
    await scheduler.sync();
    source = undefined;
    await scheduler.sync();
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
    expect(queue.removeJobScheduler).toHaveBeenCalledTimes(2);
    expect(queue.removeJobScheduler).toHaveBeenCalledWith('scuole');
  });

  it("all'avvio sincronizza e si iscrive a settings:changed", async () => {
    await scheduler.onApplicationBootstrap();
    expect(SETTINGS_CHANGED_CHANNEL).toBe('settings:changed');
    expect(sub.subscribe).toHaveBeenCalledWith('settings:changed');
    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
  });

  it('un messaggio su settings:changed risincronizza; altri canali ignorati', async () => {
    await scheduler.onApplicationBootstrap();
    source = { cron: '15 2 * * *', enabled: true };
    sub.emit('message', 'altro', 'x');
    sub.emit('message', 'settings:changed', 'dataset_sources');
    await vi.waitFor(() => expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(2));
    expect(queue.upsertJobScheduler.mock.calls[1]![1]).toEqual({ pattern: '15 2 * * *', tz: 'Europe/Rome' });
  });

  it('un cron non valido non fa cadere il worker: errore registrato', async () => {
    queue.upsertJobScheduler.mockRejectedValueOnce(new Error('Invalid cron'));
    await expect(scheduler.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalled();
    expect(sub.subscribe).toHaveBeenCalled();
  });

  it('alla chiusura annulla la sottoscrizione', async () => {
    await scheduler.onApplicationBootstrap();
    await scheduler.onModuleDestroy();
    expect(sub.unsubscribe).toHaveBeenCalled();
  });
});
