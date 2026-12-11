import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Module, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AccessRuntime } from '../../access/access-runtime.js';
import { RateLimitService } from '../../access/rate-limit.service.js';
import { SecretBox } from '../../crypto/secret-box.js';
import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import { createTempDatabase } from '../../database/test-db.js';
import { ENTITIES, MIGRATIONS } from '../../database/schema.list.js';
import { createSurfaceApp } from '../../http/create-surface-app.js';
import { SharedModule } from '../../shared/shared.module.js';
import { requireTestDatabaseUrl } from '../../test-support/test-database-url.js';
import { ScuoleLegacyModule } from './scuole.legacy.module.js';

const cfg = { trustedProxyCidrs: [] as string[] } as BootstrapConfig;

interface ObsRow {
  surface: string;
  kind: string;
  status: number;
  origin: string;
  referer: string;
  path: string;
  ip_trunc: string;
}

describe('sensore legacy /scuole.php (Postgres)', () => {
  let ds: DataSource;
  let drop: () => Promise<void>;
  let runtime: AccessRuntime;
  let app: INestApplication;
  let clock = Date.UTC(2030, 0, 1, 12, 0, 0);

  const lastObservation = async (): Promise<ObsRow> =>
    ((await ds.query('select * from access_observations order by last_seen desc, id desc limit 1')) as ObsRow[])[0] as ObsRow;

  beforeAll(async () => {
    const tmp = await createTempDatabase(requireTestDatabaseUrl(), 'leg');
    drop = tmp.drop;
    ds = await new DataSource({ type: 'postgres', url: tmp.url, entities: ENTITIES, migrations: MIGRATIONS, synchronize: false }).initialize();
    await ds.runMigrations();
    // Senza Redis: rate limit in memoria; senza subscriber: cache non avviata da pub/sub.
    runtime = new AccessRuntime({
      dataSource: ds,
      secretBox: new SecretBox(new Map([['k1', Buffer.alloc(32, 9)]]), 'k1'),
      redis: null,
      subscriber: null,
    });
    // Orologio del rate limit controllato dal test: ogni test parte da una finestra nuova che non scorre.
    (runtime as { rateLimit: RateLimitService }).rateLimit = new RateLimitService(null, () => clock);
    await runtime.start();
    @Module({ imports: [SharedModule.forRoot({ config: cfg, dataSource: ds, access: runtime }), ScuoleLegacyModule] })
    class TestModule {}
    // Montato come in main.ts: il middleware chiavi c'e', ma non vede /scuole.php.
    app = await createSurfaceApp('public', [TestModule], cfg, {
      onReject: runtime.onReject('public'),
      middleware: [runtime.publicMiddleware()],
    });
  });
  afterAll(async () => {
    try {
      await app?.close();
      await runtime?.close();
    } finally {
      try {
        await ds?.destroy();
      } finally {
        await drop?.();
      }
    }
  });
  beforeEach(async () => {
    clock += 120_000;
    await ds.query('delete from access_observations');
  });

  it('registra origine CORS, referer e IP troncato', async () => {
    await request(app.getHttpServer())
      .get('/scuole.php?limit=5')
      .set('Origin', 'https://altro.example')
      .set('Referer', 'https://altro.example/form?token=zzz')
      .expect(410);
    await runtime.observations.flush();
    expect(await lastObservation()).toMatchObject({
      surface: 'public',
      kind: 'legacy',
      status: 410,
      origin: 'https://altro.example',
      referer: 'https://altro.example/form',
      path: '/scuole.php',
      ip_trunc: expect.stringMatching(/\/(24|48)$/) as string,
    });
  });

  it('chiamata server senza Origin registrata con origine vuota', async () => {
    await request(app.getHttpServer()).get('/api/scuole.php').expect(410);
    await runtime.observations.flush();
    expect(await lastObservation()).toMatchObject({ kind: 'legacy', origin: '', path: '/api/scuole.php' });
  });

  it.each(['post', 'put', 'delete'] as const)(
    '%s su /scuole.php e /api/scuole.php: 405, registrata come legacy (status 405), CORS *',
    async (m) => {
      for (const p of ['/scuole.php', '/api/scuole.php?x=1']) {
        const res = await request(app.getHttpServer())[m](p).set('Origin', 'https://form-vecchio.example').expect(405);
        expect(res.headers['access-control-allow-origin']).toBe('*');
        expect(res.headers['allow']).toBe('GET, HEAD, OPTIONS');
      }
      await runtime.observations.flush();
      const rows = (await ds.query('select kind, status, origin, path from access_observations order by path')) as ObsRow[];
      expect(rows).toEqual([
        { kind: 'legacy', status: 405, origin: 'https://form-vecchio.example', path: '/api/scuole.php' },
        { kind: 'legacy', status: 405, origin: 'https://form-vecchio.example', path: '/scuole.php' },
      ]);
    },
  );

  it('POST su altri path resta method_not_allowed (match esatto, case-sensitive)', async () => {
    for (const p of ['/Scuole.php', '/scuole.phpx', '/public/scuole']) await request(app.getHttpServer()).post(p).expect(405);
    await runtime.observations.flush();
    const kinds = (await ds.query('select distinct kind from access_observations')) as { kind: string }[];
    expect(kinds).toEqual([{ kind: 'method_not_allowed' }]);
  });

  it('oltre 60/min per IP: la 61a e\' 429 registrata come rate_limited, non come legacy', async () => {
    for (let i = 0; i < 60; i++) await request(app.getHttpServer()).get('/scuole.php').expect(410);
    await request(app.getHttpServer()).get('/scuole.php').expect(429);
    await runtime.observations.flush();
    const rows = (await ds.query('select kind, status, count from access_observations order by kind')) as { kind: string; status: number; count: string }[];
    expect(rows.map((r) => [r.kind, r.status, Number(r.count)])).toEqual([
      ['legacy', 410, 60],
      ['rate_limited', 429, 1],
    ]);
  });
});
