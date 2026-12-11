import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { DataSource } from 'typeorm';
import { createTempDatabase } from '../../database/test-db.js';
import { ENTITIES, MIGRATIONS } from '../../database/schema.list.js';
import { requireTestDatabaseUrl } from '../../test-support/test-database-url.js';
import { AdminAuditService } from './admin-audit.service.js';

describe('AdminAuditService (Postgres)', () => {
  let ds: DataSource;
  let drop: () => Promise<void>;
  let audit: AdminAuditService;

  beforeAll(async () => {
    const tmp = await createTempDatabase(requireTestDatabaseUrl(), 'aud');
    drop = tmp.drop;
    ds = await new DataSource({ type: 'postgres', url: tmp.url, entities: ENTITIES, migrations: MIGRATIONS, synchronize: false }).initialize();
    await ds.runMigrations();
    audit = new AdminAuditService(ds);
  });
  afterAll(async () => {
    try {
      await ds?.destroy();
    } finally {
      await drop?.();
    }
  });

  it('audit non salva segreti', async () => {
    await audit.log({ actor: 'a', action: 'x', target: 't', after: { token: 'vpa1p.X', name: 'n' } });
    const rows = (await ds.query('select actor, action, target, before, after from admin_audit')) as unknown[];
    expect(JSON.stringify(rows)).not.toContain('vpa1p.X');
    expect(rows).toEqual([{ actor: 'a', action: 'x', target: 't', before: null, after: { name: 'n' } }]);
  });
});
