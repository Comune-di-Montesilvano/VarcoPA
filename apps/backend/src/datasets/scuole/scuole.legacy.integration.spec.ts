import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Module, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AccessRuntime } from '../../access/access-runtime.js';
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

  it('oltre 60/min per IP: 429 registrato come rate_limited, non come legacy', async () => {
    // Il contatore in memoria e' condiviso con i test precedenti (2 richieste gia' contate nella finestra).
    let served = 0;
    let limited = 0;
    for (let i = 0; i < 70; i++) {
      const status = (await request(app.getHttpServer()).get('/scuole.php')).status;
      if (status === 410) served++;
      else if (status === 429) limited++;
      else throw new Error(`status inatteso ${status}`);
    }
    expect(limited).toBeGreaterThan(0);
    expect(served).toBeLessThanOrEqual(60);
    await runtime.observations.flush();
    const rows = (await ds.query('select kind, status, count from access_observations order by kind')) as { kind: string; status: number; count: string }[];
    expect(rows.map((r) => [r.kind, r.status, Number(r.count)])).toEqual([
      ['legacy', 410, served],
      ['rate_limited', 429, limited],
    ]);
  });
});
