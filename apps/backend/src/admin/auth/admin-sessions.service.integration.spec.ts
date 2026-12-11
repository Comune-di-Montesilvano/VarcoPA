import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { DataSource } from 'typeorm';
import { hmacSha384 } from '../../crypto/hmac.js';
import { createTempDatabase } from '../../database/test-db.js';
import { ENTITIES, MIGRATIONS } from '../../database/schema.list.js';
import { requireTestDatabaseUrl } from '../../test-support/test-database-url.js';
import { AdminSessionsService, SESSION_ABSOLUTE_MS, SESSION_IDLE_MS } from './admin-sessions.service.js';
import type { AdminPrincipal } from './admin-principal.js';

const KEY = Buffer.alloc(48, 7);
const p: AdminPrincipal = { username: 'mario', role: 'admin' };

describe('AdminSessionsService (Postgres)', () => {
  let ds: DataSource;
  let drop: () => Promise<void>;
  let t = Date.parse('2026-12-11T08:00:00Z');
  let sessions: AdminSessionsService;

  beforeAll(async () => {
    const tmp = await createTempDatabase(requireTestDatabaseUrl(), 'ses');
    drop = tmp.drop;
    ds = await new DataSource({ type: 'postgres', url: tmp.url, entities: ENTITIES, migrations: MIGRATIONS, synchronize: false }).initialize();
    await ds.runMigrations();
    sessions = new AdminSessionsService(ds, KEY, () => t);
  });
  afterAll(async () => {
    try {
      await ds?.destroy();
    } finally {
      await drop?.();
    }
  });

  it('sessione salvata solo come HMAC', async () => {
    const tok = await sessions.create(p);
    expect(tok).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 byte base64url
    const rows = (await ds.query('select * from admin_sessions')) as { id_hash: Buffer }[];
    expect(JSON.stringify(rows)).not.toContain(tok);
    expect(rows.some((r) => r.id_hash.equals(hmacSha384(KEY, tok)))).toBe(true);
    expect(await sessions.resolve(tok)).toEqual(p);
  });

  it('token ignoto o malformato → null', async () => {
    expect(await sessions.resolve('A'.repeat(43))).toBeNull();
    expect(await sessions.resolve('')).toBeNull();
    expect(await sessions.resolve('x'.repeat(5000))).toBeNull();
  });

  it('inattivita\' oltre 30 min → scaduta; l\'attivita\' la prolunga (aggiornata al piu\' una volta al minuto)', async () => {
    const tok = await sessions.create(p);
    t += SESSION_IDLE_MS - 60_000;
    expect(await sessions.resolve(tok)).toEqual(p); // aggiorna last_seen
    t += SESSION_IDLE_MS - 60_000;
    expect(await sessions.resolve(tok)).toEqual(p);
    t += SESSION_IDLE_MS + 1;
    expect(await sessions.resolve(tok)).toBeNull();
  });

  it('scadenza assoluta 8 ore anche con attivita\' continua', async () => {
    const start = t;
    const tok = await sessions.create(p);
    while (t < start + SESSION_ABSOLUTE_MS - 20 * 60_000) {
      t += 20 * 60_000;
      expect(await sessions.resolve(tok)).toEqual(p);
    }
    t = start + SESSION_ABSOLUTE_MS + 1;
    expect(await sessions.resolve(tok)).toBeNull();
  });

  it('last_seen aggiornato al piu\' una volta al minuto', async () => {
    const tok = await sessions.create(p);
    const seen = async () =>
      ((await ds.query('select last_seen_at from admin_sessions where id_hash = $1', [hmacSha384(KEY, tok)])) as { last_seen_at: Date }[])[0]
        ?.last_seen_at.getTime();
    const created = await seen();
    t += 30_000;
    await sessions.resolve(tok);
    expect(await seen()).toBe(created);
    t += 31_000;
    await sessions.resolve(tok);
    expect(await seen()).toBe(t);
  });

  it('revoke invalida la sessione', async () => {
    const tok = await sessions.create(p);
    await sessions.revoke(tok);
    expect(await sessions.resolve(tok)).toBeNull();
  });

  it('ruolo non valido rifiutato dal DB e dal servizio', async () => {
    await expect(sessions.create({ username: 'x', role: 'root' as never })).rejects.toThrow();
    await expect(
      ds.query(`insert into admin_sessions (id_hash, username, role, expires_at) values ('\\x01', 'x', 'root', now())`),
    ).rejects.toThrow(/check/);
  });
});
