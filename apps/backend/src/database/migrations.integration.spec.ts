import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { DataSource } from 'typeorm';
import { requireTestDatabaseUrl } from '../test-support/test-database-url.js';
import { createTempDatabase } from './test-db.js';
import { ENTITIES, MIGRATIONS } from './schema.list.js';

describe('InitialSchema', () => {
  let ds: DataSource;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    const tmp = await createTempDatabase(requireTestDatabaseUrl(), 'mig');
    drop = tmp.drop;
    ds = await new DataSource({
      type: 'postgres',
      url: tmp.url,
      entities: ENTITIES,
      migrations: MIGRATIONS,
      synchronize: false,
    }).initialize();
    await ds.runMigrations();
  });
  afterAll(async () => {
    try {
      await ds?.destroy();
    } finally {
      await drop?.();
    }
  });

  it('crea tutte le tabelle', async () => {
    const t: { table_name: string }[] = await ds.query(
      `select table_name from information_schema.tables where table_schema='public'`,
    );
    expect(t.map((r) => r.table_name)).toEqual(
      expect.arrayContaining([
        'app_settings', 'dataset_sources', 'dataset_versions', 'dataset_active', 'import_runs',
        'scuole', 'public_keys', 'access_observations', 'admin_audit', 'admin_sessions',
      ]),
    );
  });

  it('non rimangono migrazioni pendenti', async () => {
    expect(await ds.showMigrations()).toBe(false);
  });

  const obs = (keyId: string | null) =>
    ds.query(
      `insert into access_observations (surface, kind, status, key_id, origin, referer, path, ip_trunc, user_agent, day)
       values ('public','no_key',401,$1,'o','r','/p','1.2.3.0','ua','2026-01-01')`,
      [keyId],
    );

  it('dedup access_observations tratta key_id NULL come uguale', async () => {
    await obs(null);
    await expect(obs(null)).rejects.toThrow(/duplicate key/);
    await obs('k1');
    await expect(obs('k1')).rejects.toThrow(/duplicate key/);
  });

  it('path oltre 200 caratteri rifiutato', async () => {
    await expect(
      ds.query(
        `insert into access_observations (surface, kind, status, path, day) values ('admin','not_found',404,$1,'2026-01-01')`,
        ['/' + 'a'.repeat(200)],
      ),
    ).rejects.toThrow(/check/);
  });

  it.each([
    ['origin', 255],
    ['referer', 512],
    ['user_agent', 200],
    ['ip_trunc', 64],
    ['path', 200],
  ])('%s: accetta esattamente %i caratteri e rifiuta di piu', async (col, max) => {
    const ins = (len: number) =>
      ds.query(
        `insert into access_observations (surface, kind, status, ${col}, day) values ('admin','not_found',404,$1,'2026-02-02')`,
        ['x'.repeat(len)],
      );
    await ins(max);
    await expect(ins(max + 1)).rejects.toThrow(/check/);
  });

  it('i check di stato rifiutano valori fuori elenco', async () => {
    await expect(
      ds.query(`insert into dataset_versions (dataset, status) values ('scuole','bogus')`),
    ).rejects.toThrow(/check/);
  });

  // Indipendenti dall'ordine: ogni test ripristina (o riparte da) tutte le migrazioni applicate.
  it('il seed della sorgente scuole e\' reversibile', async () => {
    await ds.runMigrations();
    expect(await ds.query(`select 1 from dataset_sources where dataset = 'scuole'`)).toHaveLength(1);
    // Le migrazioni successive al seed vanno annullate prima.
    const after = MIGRATIONS.length - 1 - MIGRATIONS.findIndex((m) => m.name === 'SeedScuoleSource1800000000001');
    for (let i = 0; i < after; i++) await ds.undoLastMigration();
    await ds.undoLastMigration();
    expect(await ds.query(`select 1 from dataset_sources where dataset = 'scuole'`)).toHaveLength(0);
    await ds.runMigrations();
    expect(await ds.query(`select 1 from dataset_sources where dataset = 'scuole'`)).toHaveLength(1);
  });

  it('admin_sessions: last_seen_at e vincolo sul ruolo, reversibili', async () => {
    await ds.runMigrations();
    const cols = async () =>
      ((await ds.query(`select column_name from information_schema.columns where table_name = 'admin_sessions'`)) as { column_name: string }[]).map(
        (c) => c.column_name,
      );
    expect(await cols()).toContain('last_seen_at');
    await expect(
      ds.query(`insert into admin_sessions (id_hash, username, role, expires_at) values ('\\x02', 'u', 'root', now())`),
    ).rejects.toThrow(/check/);
    const after = MIGRATIONS.length - 1 - MIGRATIONS.findIndex((m) => m.name === 'AdminSessionsIdle1800000000002');
    for (let i = 0; i <= after; i++) await ds.undoLastMigration();
    expect(await cols()).not.toContain('last_seen_at');
    await ds.runMigrations();
    expect(await cols()).toContain('last_seen_at');
  });

  it('access_observations: tipi admin forbidden_role e bad_request, reversibili', async () => {
    await ds.runMigrations();
    const ins = (kind: string) =>
      ds.query(`insert into access_observations (surface, kind, status, day) values ('admin', $1, 403, '2026-03-03')`, [kind]);
    await ins('forbidden_role');
    await ins('bad_request');
    await expect(ins('boh')).rejects.toThrow(/check/);
    const after = MIGRATIONS.length - 1 - MIGRATIONS.findIndex((m) => m.name === 'ObservationKindsAdmin1800000000003');
    for (let i = 0; i <= after; i++) await ds.undoLastMigration();
    await expect(ins('forbidden_role')).rejects.toThrow(/check/);
    await ds.runMigrations();
  });

  it('dataset_versions.content_hash, dataset_rejected_hashes ed esiti unchanged/rejected, reversibili', async () => {
    await ds.runMigrations();
    const run = (status: string) =>
      ds.query(`insert into import_runs (dataset, trigger, status) values ('scuole', 'cron', $1)`, [status]);
    await run('unchanged');
    await run('rejected');
    await expect(run('boh')).rejects.toThrow(/check/);
    await ds.query(`insert into dataset_versions (dataset, status, content_hash) values ('scuole', 'failed', 'abc')`);
    await ds.query(`insert into dataset_rejected_hashes (dataset, content_hash) values ('scuole', 'abc')`);
    await expect(
      ds.query(`insert into dataset_rejected_hashes (dataset, content_hash) values ('scuole', 'abc')`),
    ).rejects.toThrow(/duplicate/);
    const after = MIGRATIONS.length - 1 - MIGRATIONS.findIndex((m) => m.name === 'DatasetContentHash1800000000004');
    for (let i = 0; i <= after; i++) await ds.undoLastMigration();
    await expect(run('unchanged')).rejects.toThrow(/check/);
    const t = await ds.query(`select 1 from information_schema.tables where table_name = 'dataset_rejected_hashes'`);
    expect(t).toHaveLength(0);
    await ds.runMigrations();
    await ds.query(`delete from import_runs`);
    await ds.query(`delete from dataset_versions`);
  });

  it('down rimuove le tabelle', async () => {
    await ds.runMigrations();
    for (let i = 0; i < MIGRATIONS.length; i++) await ds.undoLastMigration();
    const t = await ds.query(`select 1 from information_schema.tables where table_schema='public' and table_name='scuole'`);
    expect(t).toHaveLength(0);
    // Ripristino per eventuali test successivi.
    await ds.runMigrations();
  });
});
