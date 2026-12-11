import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { IMPORT_JOB_OPTIONS, MANUAL_IMPORT_JOB_ID, MANUAL_IMPORT_JOB_OPTIONS } from '../datasets/import-queue.js';

/** BullMQ reale (Redis di sviluppo/CI): l'id deterministico deduplica i click ripetuti. */
describe('import manuale su BullMQ reale', () => {
  let connection: Redis;
  let queue: Queue;

  beforeAll(() => {
    const url = process.env['REDIS_URL'];
    if (!url) throw new Error('REDIS_URL non impostata (in dev: docker compose run --rm backend pnpm test:integration)');
    connection = new Redis(url, { maxRetriesPerRequest: null });
    queue = new Queue(`test-manual-import-${randomBytes(4).toString('hex')}`, { connection });
  });
  afterAll(async () => {
    await queue?.obliterate({ force: true });
    await queue?.close();
    connection?.disconnect();
  });

  it('due add con lo stesso jobId → un solo job in attesa, stesso id', async () => {
    const opts = { ...IMPORT_JOB_OPTIONS, ...MANUAL_IMPORT_JOB_OPTIONS };
    const a = await queue.add('import', { dataset: 'scuole', trigger: 'manual' }, opts);
    const b = await queue.add('import', { dataset: 'scuole', trigger: 'manual' }, opts);
    expect(a.id).toBe(MANUAL_IMPORT_JOB_ID);
    expect(b.id).toBe(MANUAL_IMPORT_JOB_ID);
    expect(await queue.getWaitingCount()).toBe(1);
  });
});
