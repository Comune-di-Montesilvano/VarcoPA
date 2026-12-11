import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { DataSource } from 'typeorm';
import { createTempDatabase } from '../database/test-db.js';
import { ENTITIES, MIGRATIONS } from '../database/schema.list.js';
import { requireTestDatabaseUrl } from '../test-support/test-database-url.js';
import { DAILY_ROW_CAPS, ObservationsService, type ObservationInput, type ObservationsDb } from './observations.service.js';

const o: ObservationInput = {
  surface: 'public',
  kind: 'origin_not_allowed',
  status: 403,
  keyId: null,
  origin: 'https://o.example',
  referer: 'https://o.example/form?x=1',
  path: '/public/scuole?token=SEGRETO',
  ip: '203.0.113.77',
  userAgent: 'Mozilla/5.0',
};

describe('ObservationsService (Postgres)', () => {
  let ds: DataSource;
  let drop: () => Promise<void>;
  let now = Date.UTC(2026, 11, 11, 9, 0, 0);
  let obs: ObservationsService;
  const countRows = async () => Number(((await ds.query('select count(*) as n from access_observations')) as { n: string }[])[0]?.n);
  const anyIpNotTruncated = async () =>
    Number(
      ((await ds.query(`select count(*) as n from access_observations where ip_trunc <> '' and ip_trunc !~ '/(24|48)$'`)) as { n: string }[])[0]?.n,
    ) > 0;

  beforeAll(async () => {
    const tmp = await createTempDatabase(requireTestDatabaseUrl(), 'obs');
    drop = tmp.drop;
    ds = await new DataSource({ type: 'postgres', url: tmp.url, entities: ENTITIES, migrations: MIGRATIONS, synchronize: false }).initialize();
    await ds.runMigrations();
  });
  afterAll(async () => {
    try {
      await ds?.destroy();
    } finally {
      await drop?.();
    }
  });
  beforeEach(async () => {
    await ds.query('delete from access_observations');
    now += 86_400_000; // giorno nuovo per ogni test
    obs = new ObservationsService(ds as unknown as ObservationsDb, () => now);
  });

  it('osservazioni: IP troncato e cardinalità limitata', async () => {
    for (let i = 0; i < DAILY_ROW_CAPS.access + 1000; i++) obs.record({ ...o, origin: `https://o${i}.example` });
    await obs.flush();
    expect(await countRows()).toBeLessThanOrEqual(DAILY_ROW_CAPS.access + 1);
    expect(await anyIpNotTruncated()).toBe(false);
    const other = (await ds.query(`select count from access_observations where origin = '(altro)'`)) as { count: string }[];
    expect(Number(other[0]?.count)).toBe(1000);
  });

  it('tetto giornaliero anche tra flush successivi', async () => {
    for (let i = 0; i < DAILY_ROW_CAPS.access - 10; i++) obs.record({ ...o, origin: `https://a${i}.example` });
    await obs.flush();
    for (let i = 0; i < 50; i++) obs.record({ ...o, origin: `https://b${i}.example` });
    obs.record({ ...o, origin: 'https://a0.example' }); // esistente: aggiornata, non conta come nuova
    await obs.flush();
    expect(await countRows()).toBe(DAILY_ROW_CAPS.access + 1);
    const a0 = (await ds.query(`select count from access_observations where origin = 'https://a0.example'`)) as { count: string }[];
    expect(Number(a0[0]?.count)).toBe(2);
    const other = (await ds.query(`select count from access_observations where origin = '(altro)'`)) as { count: string }[];
    expect(Number(other[0]?.count)).toBe(40);
  });

  it('scansione che esaurisce il suo tetto: una nuova origine legacy e no_key restano registrate', async () => {
    for (let i = 0; i < DAILY_ROW_CAPS.scan + 500; i++) {
      obs.record({ ...o, kind: 'not_found', status: 404, origin: '', path: `/wp-admin/${i}.php` });
    }
    await obs.flush();
    obs.record({ ...o, kind: 'not_found', status: 404, origin: '', path: '/ancora/uno' });
    obs.record({ ...o, kind: 'legacy', status: 410, origin: 'https://legacy.example', path: '/scuole.php' });
    obs.record({ ...o, kind: 'no_key', status: 401, origin: 'https://nuovo.example' });
    await obs.flush();
    const scan = (await ds.query(`select count(*)::int as n from access_observations where kind = 'not_found'`)) as { n: number }[];
    expect(scan[0]!.n).toBe(DAILY_ROW_CAPS.scan + 1);
    const other = (await ds.query(`select count from access_observations where kind = 'not_found' and path = '(altro)'`)) as {
      count: string;
    }[];
    expect(Number(other[0]?.count)).toBe(501);
    const kept = (await ds.query(
      `select kind, origin, path from access_observations where kind in ('legacy', 'no_key') order by kind`,
    )) as { kind: string; origin: string; path: string }[];
    expect(kept).toEqual([
      { kind: 'legacy', origin: 'https://legacy.example', path: '/scuole.php' },
      { kind: 'no_key', origin: 'https://nuovo.example', path: '/public/scuole' },
    ]);
  });

  it('stessa combinazione: una riga, contatore sommato tra flush, first/last seen', async () => {
    obs.record(o);
    obs.record(o);
    await obs.flush();
    now += 1000;
    obs.record(o);
    await obs.flush();
    const rows = (await ds.query('select count, first_seen, last_seen, path, referer, ip_trunc from access_observations')) as {
      count: string;
      first_seen: Date;
      last_seen: Date;
      path: string;
      referer: string;
      ip_trunc: string;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ count: '3', path: '/public/scuole', referer: 'https://o.example/form', ip_trunc: '203.0.113.0/24' });
    expect(rows[0]!.last_seen.getTime() - rows[0]!.first_seen.getTime()).toBe(1000);
    expect(JSON.stringify(rows)).not.toContain('SEGRETO');
  });

  it('caso peggiore multibyte ai limiti: inserito (sanitize ASCII prima del troncamento)', async () => {
    obs.record({
      ...o,
      keyId: 'K'.repeat(16),
      origin: '😀'.repeat(400),
      referer: '😀'.repeat(900),
      path: '/' + '😀'.repeat(400),
      userAgent: '😀'.repeat(400),
      ip: '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff',
    });
    await obs.flush();
    const rows = (await ds.query('select origin, referer, path, user_agent, ip_trunc from access_observations')) as Record<string, string>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.origin).toBe('?'.repeat(255));
    expect(rows[0]!.referer).toHaveLength(512);
    expect(rows[0]!.ip_trunc).toBe('2001:db8:ffff::/48');
  });

  it('superfici e tipi distinti restano righe distinte', async () => {
    obs.record(o);
    obs.record({ ...o, surface: 'admin', kind: 'not_found', status: 404 });
    obs.record({ ...o, kind: 'rate_limited', status: 429 });
    await obs.flush();
    expect(await countRows()).toBe(3);
  });
});
