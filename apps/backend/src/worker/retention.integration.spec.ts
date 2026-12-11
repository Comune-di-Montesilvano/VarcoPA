import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { DataSource } from 'typeorm';
import { dayOf } from '../access/observations.service.js';
import { createTempDatabase } from '../database/test-db.js';
import { ENTITIES, MIGRATIONS } from '../database/schema.list.js';
import { requireTestDatabaseUrl } from '../test-support/test-database-url.js';
import { RetentionService } from './retention.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => dayOf(Date.now() - n * DAY_MS);

describe('RetentionService (Postgres)', () => {
  let ds: DataSource;
  let drop: () => Promise<void>;
  let retention: RetentionService;

  const insertObservation = ({ day }: { day: string }) =>
    ds.query(`insert into access_observations (surface, kind, status, day, path) values ('public', 'no_key', 401, $1, $2)`, [day, `/p/${day}`]);
  const countObservations = async () => Number(((await ds.query('select count(*)::int as n from access_observations')) as { n: number }[])[0]!.n);
  const insertAudit = (ageDays: number) =>
    ds.query(`insert into admin_audit (actor, action, target, at) values ('t', 'x', 'y', now() - interval '1 day' * $1)`, [ageDays]);
  const insertSession = (tag: number, o: { expiresIn: number; idleMin?: number; revoked?: boolean }) =>
    ds.query(
      `insert into admin_sessions (id_hash, username, role, expires_at, last_seen_at, revoked_at)
       values ($1, 'u', 'admin', now() + interval '1 minute' * $2, now() - interval '1 minute' * $3, $4)`,
      [Buffer.from([tag]), o.expiresIn, o.idleMin ?? 0, o.revoked ? new Date() : null],
    );

  beforeAll(async () => {
    const tmp = await createTempDatabase(requireTestDatabaseUrl(), 'ret');
    drop = tmp.drop;
    ds = await new DataSource({ type: 'postgres', url: tmp.url, entities: ENTITIES, migrations: MIGRATIONS, synchronize: false }).initialize();
    await ds.runMigrations();
    retention = new RetentionService(ds);
  });
  afterAll(async () => {
    try {
      await ds?.destroy();
    } finally {
      await drop?.();
    }
  });
  beforeEach(async () => {
    for (const t of ['access_observations', 'admin_audit', 'admin_sessions']) await ds.query(`delete from ${t}`);
  });

  it('retention cancella osservazioni oltre 90 giorni', async () => {
    await insertObservation({ day: daysAgo(91) });
    await retention.run();
    expect(await countObservations()).toBe(0);
  });

  it('tiene le osservazioni entro 90 giorni', async () => {
    await insertObservation({ day: daysAgo(90) });
    await insertObservation({ day: daysAgo(0) });
    await retention.run();
    expect(await countObservations()).toBe(2);
  });

  it('audit oltre 90 giorni cancellato, recente tenuto; sessioni scadute, inattive o revocate cancellate', async () => {
    await insertAudit(91);
    await insertAudit(89);
    await insertSession(1, { expiresIn: 60 }); // valida
    await insertSession(2, { expiresIn: -1 }); // scaduta
    await insertSession(3, { expiresIn: 60, idleMin: 31 }); // inattiva
    await insertSession(4, { expiresIn: 60, revoked: true }); // revocata
    const first = await retention.run();
    expect(first).toEqual({ observations: 0, audit: 1, sessions: 3 });
    expect(await ds.query('select actor from admin_audit')).toHaveLength(1);
    expect(await ds.query('select id_hash from admin_sessions')).toEqual([{ id_hash: Buffer.from([1]) }]);
    // Idempotente: una seconda esecuzione non trova nulla.
    expect(await retention.run()).toEqual({ observations: 0, audit: 0, sessions: 0 });
  });
});
