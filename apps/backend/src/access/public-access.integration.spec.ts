import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Controller, Get, Module, type INestApplication } from '@nestjs/common';
import { Redis } from 'ioredis';
import request from 'supertest';
import { DataSource } from 'typeorm';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { SecretBox } from '../crypto/secret-box.js';
import { createTempDatabase } from '../database/test-db.js';
import { ENTITIES, MIGRATIONS } from '../database/schema.list.js';
import { ScuolePublicController } from '../datasets/scuole/scuole.public.controller.js';
import { ScuoleQueryService } from '../datasets/scuole/scuole.query.js';
import { createSurfaceApp } from '../http/create-surface-app.js';
import { Scope, Surface } from '../http/surface.decorator.js';
import { requireTestDatabaseUrl } from '../test-support/test-database-url.js';
import { AccessRuntime, createAccessRuntime } from './access-runtime.js';
import { keyBucket, RATE_LIMIT_PER_KEY, RATE_LIMIT_WINDOW_SEC } from './public-access.middleware.js';
import { PublicKeyInputError, PublicKeyNotFoundError } from './public-keys.service.js';

function requireRedisUrl(): string {
  const url = process.env.REDIS_URL;
  if (!url) throw new Error('REDIS_URL non impostata: questo spec richiede Redis (docker compose run --rm backend pnpm test:integration)');
  return url;
}

const SITE = 'https://www.comune.example';
const cfg = { trustedProxyCidrs: [] as string[] } as BootstrapConfig;

/** Spia sul servizio: dice se una richiesta e' arrivata all'handler di /public/scuole. */
const search = vi.fn(async () => []);
@Module({ controllers: [ScuolePublicController], providers: [{ provide: ScuoleQueryService, useValue: { search } }] })
class ScuoleTestModule {}

@Surface('admin')
@Scope('admin:read')
@Controller('api/admin/ping')
class AdminPing {
  @Get() ping() {
    return { ok: true };
  }
}
@Module({ controllers: [AdminPing] })
class AdminTestModule {}

interface ObsRow {
  surface: string;
  kind: string;
  status: number;
  key_id: string | null;
  origin: string;
  referer: string;
  path: string;
  ip_trunc: string;
  user_agent: string;
}

describe('accesso pubblico (Postgres + Redis)', () => {
  let ds: DataSource;
  let drop: () => Promise<void>;
  let redis: Redis;
  let subscriber: Redis;
  let probe: Redis;
  let runtime: AccessRuntime;
  let app: INestApplication;
  let adminApp: INestApplication;
  let token: string;
  let id: string;
  const http = () => request(app.getHttpServer());

  const lastObservation = async (): Promise<ObsRow> =>
    ((await ds.query('select * from access_observations order by last_seen desc, id desc limit 1')) as ObsRow[])[0] as ObsRow;
  const setMode = async (mode: 'observe' | 'enforce') => {
    await runtime.settings.set('public.accessMode', mode, 'test');
    await runtime.cache.refresh();
  };
  const hit = () => runtime.rateLimit.hit(keyBucket(id, '127.0.0.0/24'), RATE_LIMIT_PER_KEY, RATE_LIMIT_WINDOW_SEC);

  beforeAll(async () => {
    const tmp = await createTempDatabase(requireTestDatabaseUrl(), 'acc');
    drop = tmp.drop;
    ds = await new DataSource({ type: 'postgres', url: tmp.url, entities: ENTITIES, migrations: MIGRATIONS, synchronize: false }).initialize();
    await ds.runMigrations();
    const url = requireRedisUrl();
    redis = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 250 });
    subscriber = new Redis(url);
    probe = new Redis(url);
    await Promise.all([redis, subscriber, probe].map((r) => new Promise((ok) => (r.status === 'ready' ? ok(null) : r.once('ready', ok)))));
    runtime = new AccessRuntime({
      dataSource: ds,
      secretBox: new SecretBox(new Map([['k1', Buffer.alloc(32, 9)]]), 'k1'),
      redis,
      subscriber,
    });
    await runtime.start();
    app = await createSurfaceApp('public', [ScuoleTestModule], cfg, {
      onReject: runtime.onReject('public'),
      middleware: [runtime.publicMiddleware()],
    });
    adminApp = await createSurfaceApp('admin', [AdminTestModule], cfg, { onReject: runtime.onReject('admin') });
  });
  afterAll(async () => {
    try {
      await app?.close();
      await adminApp?.close();
      await runtime?.close();
      await Promise.allSettled([redis, subscriber, probe].map((r) => r?.quit()));
    } finally {
      try {
        await ds?.destroy();
      } finally {
        await drop?.();
      }
    }
  });
  beforeEach(async () => {
    // Chiave nuova per test: contatori di rate limit isolati.
    const created = await runtime.publicKeys.create({ name: 'sito', origins: [SITE], allowServer: false }, 'test');
    token = created.token;
    id = created.record.id;
    await setMode('observe');
  });

  describe('PublicKeysService', () => {
    it('create: segreto cifrato a riposo, audit senza segreti, reveal ricompone il token', async () => {
      const row = ((await ds.query('select secret_enc from public_keys where id = $1', [id])) as { secret_enc: string }[])[0];
      expect(row?.secret_enc).toMatch(/^v1:k1:/);
      expect(row?.secret_enc).not.toContain(token.split('.')[2]);
      expect(await runtime.publicKeys.reveal(id, 'admin1')).toBe(token);
      const audit = (await ds.query(`select actor, action, before, after from admin_audit where target = $1 order by id`, [id])) as unknown[];
      expect(audit).toEqual([
        { actor: 'test', action: 'public_key.create', before: null, after: expect.objectContaining({ origins: [SITE] }) },
        { actor: 'admin1', action: 'public_key.reveal', before: null, after: null },
      ]);
      expect(JSON.stringify(audit)).not.toContain(token.split('.')[2]);
    });

    it('update e revoke: audit prima/dopo, list aggiornata', async () => {
      const upd = await runtime.publicKeys.update(id, { origins: [SITE, 'https://altro.example'], allowServer: true }, 'admin1');
      expect(upd).toMatchObject({ name: 'sito', allowServer: true, origins: [SITE, 'https://altro.example'] });
      await runtime.publicKeys.revoke(id, 'admin1');
      await runtime.publicKeys.revoke(id, 'admin1'); // idempotente
      expect((await runtime.publicKeys.list()).find((k) => k.id === id)?.status).toBe('revoked');
      const actions = (await ds.query('select action from admin_audit where target = $1 order by id', [id])) as { action: string }[];
      expect(actions.map((a) => a.action)).toEqual(['public_key.create', 'public_key.update', 'public_key.revoke']);
    });

    it('input non valido rifiutato; id ignoto → PublicKeyNotFoundError', async () => {
      await expect(runtime.publicKeys.create({ name: 'x', origins: ['https://a.example/path'], allowServer: false }, 't')).rejects.toThrow(PublicKeyInputError);
      await expect(runtime.publicKeys.create({ name: ' ', origins: [], allowServer: false }, 't')).rejects.toThrow(PublicKeyInputError);
      await expect(runtime.publicKeys.create({ name: 'x', origins: ['null'], allowServer: false }, 't')).rejects.toThrow(PublicKeyInputError);
      await expect(runtime.publicKeys.reveal('AAAAAAAAAAAAAAAA', 't')).rejects.toThrow(PublicKeyNotFoundError);
      await expect(runtime.publicKeys.revoke('AAAAAAAAAAAAAAAA', 't')).rejects.toThrow(PublicKeyNotFoundError);
    });

    it('ogni mutazione pubblica access:changed e la cache si aggiorna senza refresh esplicito', async () => {
      const sub = new Redis(requireRedisUrl());
      try {
        const got = new Promise<string>((ok) => sub.on('message', (ch: string) => ok(ch)));
        await sub.subscribe('access:changed');
        await runtime.publicKeys.update(id, { origins: [SITE, 'https://nuovo.example'] }, 't');
        expect(await got).toBe('access:changed');
        await expect.poll(() => runtime.cache.snapshot().allOrigins.has('https://nuovo.example'), { timeout: 3000 }).toBe(true);
      } finally {
        await sub.quit();
      }
    });

    it('last_used_at aggiornato in modo asincrono', async () => {
      await setMode('enforce');
      await http().get('/public/scuole').set('X-Api-Key', token).set('Origin', SITE).expect(200);
      await expect
        .poll(async () => ((await ds.query('select last_used_at from public_keys where id = $1', [id])) as { last_used_at: Date | null }[])[0]?.last_used_at, {
          timeout: 3000,
        })
        .not.toBeNull();
    });
  });

  it('preflight senza chiave da origine ammessa → 204 con CORS', () =>
    http()
      .options('/public/scuole')
      .set('Origin', SITE)
      .set('Access-Control-Request-Headers', 'x-api-key')
      .expect(204)
      .expect('access-control-allow-origin', SITE)
      .expect('access-control-allow-headers', /X-Api-Key/i));

  it('chiave valida → 200, Vary con Origin e X-Api-Key', async () => {
    await setMode('enforce');
    const res = await http().get('/public/scuole').set('X-Api-Key', token).set('Origin', SITE).expect(200).expect('access-control-allow-origin', SITE);
    expect(res.headers['vary']).toMatch(/Origin/);
    expect(res.headers['vary']).toMatch(/X-Api-Key/);
  });

  it('403 porta comunque header CORS', async () => {
    await setMode('enforce');
    await http().get('/public/scuole').set('X-Api-Key', token).set('Origin', 'https://evil.example').expect(403).expect('cache-control', 'no-store');
  });

  it('chiave revocata → 401 entro un refresh', async () => {
    await setMode('enforce');
    await runtime.publicKeys.revoke(id, 't');
    await runtime.cache.refresh();
    await http().get('/public/scuole').set('X-Api-Key', token).set('Origin', SITE).expect(401);
  });

  it('rate limit → 429', async () => {
    for (let i = 0; i < 120; i++) await hit();
    const res = await http().get('/public/scuole').set('X-Api-Key', token).set('Origin', SITE).expect(429).expect('cache-control', 'no-store');
    expect(res.headers['retry-after']).toMatch(/^\d+$/);
    await runtime.observations.flush();
    expect(await lastObservation()).toMatchObject({ kind: 'rate_limited', status: 429, surface: 'public', key_id: id });
  });

  it.each([
    ['enforce senza chiave', () => http().get('/public/scuole').set('Origin', SITE), 'no_key', 401, 'enforce'],
    ['origine non ammessa', () => http().get('/public/scuole').set('X-Api-Key', token).set('Origin', 'https://evil.example'), 'origin_not_allowed', 403, 'enforce'],
    ['path non canonico', () => http().get('/public/%2e%2e/private'), 'bad_path', 400, 'observe'],
    ['metodo non ammesso', () => http().post('/public/scuole'), 'method_not_allowed', 405, 'observe'],
    ['scansione /private sul pubblico', () => http().get('/private/qualcosa'), 'not_found', 404, 'observe'],
  ] as const)('ogni rifiuto è registrato: %s', async (_n, call, kind, status, mode) => {
    await setMode(mode);
    await call().expect(status);
    await runtime.observations.flush();
    expect(await lastObservation()).toMatchObject({ kind, status, surface: 'public' });
  });

  // Invariante: nessuna route di /public raggiungibile senza passare dal middleware
  // chiavi. Varianti codificate o alterate del prefisso non arrivano all'handler.
  describe.each(['observe', 'enforce'] as const)('varianti codificate del path (%s)', (mode) => {
    it.each([
      '/%70ublic/scuole',
      '/%50ublic/scuole',
      '/public/%73cuole',
      '/public/scuol%65',
      '/%70%75%62%6c%69%63/%73%63%75%6f%6c%65',
      '/PUBLIC/scuole',
      '/Public/Scuole',
      '/public/scuole%2F',
      '/public%2Fscuole',
      '/public/./scuole',
      '/x/../public/scuole',
      '/public//scuole',
    ])('%s: mai all\'handler senza controllo della chiave, rifiuto registrato', async (path) => {
      await setMode(mode);
      search.mockClear();
      await ds.query('delete from access_observations');
      const res = await http().get(path).set('Origin', 'https://evil.example');
      // observe: il path alterato non e' una route (400/404); enforce: 401 dal middleware se il prefisso e' /public.
      expect(mode === 'observe' ? [400, 404] : [400, 401, 404]).toContain(res.status);
      expect(search).not.toHaveBeenCalled();
      await runtime.observations.flush();
      const o = await lastObservation();
      expect(o).toMatchObject({ surface: 'public', status: res.status });
      expect(['bad_path', 'not_found', 'no_key']).toContain(o.kind);
    });
  });

  it('controllo: il path canonico arriva all\'handler', async () => {
    search.mockClear();
    await http().get('/public/scuole').set('X-Api-Key', token).set('Origin', SITE).expect(200);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('osservazione in observe: servita (200) e registrata', async () => {
    await http().get('/public/scuole').set('Origin', SITE).set('User-Agent', 'test-ua').expect(200);
    await runtime.observations.flush();
    expect(await lastObservation()).toMatchObject({ kind: 'no_key', status: 401, surface: 'public', origin: SITE, user_agent: 'test-ua' });
  });

  it('404 sul listener admin registrato con surface admin', async () => {
    await request(adminApp.getHttpServer()).get('/admin').expect(404);
    await runtime.observations.flush();
    expect(await lastObservation()).toMatchObject({ kind: 'not_found', status: 404, surface: 'admin', path: '/admin' });
  });

  it('registra il path senza query string', async () => {
    await http().get('/private/x?token=SEGRETO').expect(404);
    await runtime.observations.flush();
    const o = await lastObservation();
    expect(o.path).toBe('/private/x');
    expect(JSON.stringify(o)).not.toContain('SEGRETO');
  });

  it('mai il valore di X-Api-Key nelle osservazioni', async () => {
    await setMode('enforce');
    await http().get('/public/scuole').set('X-Api-Key', token).set('Origin', 'https://evil.example').expect(403);
    await runtime.observations.flush();
    const rows = (await ds.query('select * from access_observations')) as unknown[];
    expect(JSON.stringify(rows)).not.toContain(token.split('.')[2]);
    expect(await lastObservation()).toMatchObject({ key_id: id, ip_trunc: expect.stringMatching(/\/(24|48)$/) });
  });

  it('Redis irraggiungibile all\'avvio: start non si blocca, il pubblico serve con la config del DB, close e\' rapido', async () => {
    await setMode('enforce');
    const offline = createAccessRuntime(
      {
        redisUrl: 'redis://127.0.0.1:1',
        encryption: { keys: new Map([['k1', Buffer.alloc(32, 9)]]), activeKid: 'k1' },
      } as BootstrapConfig,
      ds,
    );
    let offlineApp: INestApplication | undefined;
    try {
      const t0 = Date.now();
      await offline.start();
      expect(Date.now() - t0).toBeLessThan(3000);
      offlineApp = await createSurfaceApp('public', [ScuoleTestModule], cfg, {
        onReject: offline.onReject('public'),
        middleware: [offline.publicMiddleware()],
      });
      await request(offlineApp.getHttpServer()).get('/public/scuole').set('X-Api-Key', token).set('Origin', SITE).expect(200);
      await request(offlineApp.getHttpServer()).get('/public/scuole').set('Origin', SITE).expect(401);
    } finally {
      await offlineApp?.close();
      const t1 = Date.now();
      await offline.close();
      expect(Date.now() - t1).toBeLessThan(3000);
    }
  });

  // Ultimo: scollega il client comandi del runtime.
  it('Redis giù: richiesta pubblica servita con ultima config', async () => {
    await setMode('enforce');
    redis.disconnect();
    await http().get('/public/scuole').set('X-Api-Key', token).set('Origin', SITE).expect(200);
    // Il rate limit continua in memoria.
    expect(await probe.ping()).toBe('PONG');
  });
});
