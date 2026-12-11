import { describe, it, expect } from 'vitest';
import { DataSource } from 'typeorm';

describe('dev stack', () => {
  it('raggiunge il Postgres di test', async () => {
    const ds = await new DataSource({ type: 'postgres', url: process.env.TEST_DATABASE_URL }).initialize();
    const [{ v }] = await ds.query('select 1 as v');
    expect(v).toBe(1);
    await ds.destroy();
  });
});
