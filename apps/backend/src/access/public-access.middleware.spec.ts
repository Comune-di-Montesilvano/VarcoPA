import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Controller, Get, Module, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { createSurfaceApp } from '../http/create-surface-app.js';
import { LegacyRoute, Surface } from '../http/surface.decorator.js';
import { ConfigCache, type AccessSnapshot, type LoadedKey } from './config-cache.js';
import type { ObservationKind } from './access-policy.js';
import { createPublicAccessMiddleware, keyBucket, PUBLIC_ACCESS_EXEMPT_PATHS } from './public-access.middleware.js';
import { generatePublicKey } from './public-key.format.js';
import { RateLimitService } from './rate-limit.service.js';

// Peer di test fidato: X-Forwarded-For simula client in /24 diversi.
const cfg = { trustedProxyCidrs: ['127.0.0.1/32', '::1/128'] } as BootstrapConfig;
const LOCAL = '127.0.0.0/24';
const SITE = 'https://www.comune.example';
const OTHER_SITE = 'https://altro.example';

@Surface('public')
@Controller('public')
class PublicCtl {
  @Get('scuole') scuole() {
    return [];
  }
  @Get('healthz') health() {
    return { ok: true };
  }
}

@Surface('public')
@LegacyRoute()
@Controller()
class LegacyCtl {
  @Get('scuole.php') legacy() {
    return { legacy: true };
  }
}

@Module({ controllers: [PublicCtl, LegacyCtl] })
class TestModule {}

const site = generatePublicKey();
const server = generatePublicKey();
const other = generatePublicKey();
const revoked = generatePublicKey();

interface Recorded {
  status: number;
  kind: ObservationKind;
  surface: string;
  keyId: string | null;
  path: string;
}

describe('middleware di accesso a /public', () => {
  let app: INestApplication;
  let mode: 'observe' | 'enforce' = 'observe';
  let keys: LoadedKey[];
  let clock = 1_800_000_000_000;
  let cache: ConfigCache;
  let snapshotOverride: AccessSnapshot | null = null;
  const recorded: Recorded[] = [];
  const markUsed = vi.fn<(id: string) => void>();
  let rateLimit: RateLimitService;
  const http = () => request(app.getHttpServer());

  const resetKeys = () => {
    keys = [
      { record: { id: site.id, name: 'sito', origins: [SITE], allowServer: false, status: 'active' }, secret: site.secret },
      { record: { id: server.id, name: 'server', origins: [], allowServer: true, status: 'active' }, secret: server.secret },
      { record: { id: other.id, name: 'altro', origins: [OTHER_SITE], allowServer: false, status: 'active' }, secret: other.secret },
      { record: { id: revoked.id, name: 'vecchia', origins: ['https://vecchio.example'], allowServer: false, status: 'revoked' }, secret: null },
    ];
  };

  beforeAll(async () => {
    resetKeys();
    cache = new ConfigCache({ load: () => Promise.resolve({ mode, keys }) });
    rateLimit = new RateLimitService(null, () => clock);
    const mw = createPublicAccessMiddleware({
      snapshot: () => snapshotOverride ?? cache.snapshot(),
      observations: {
        recordRejection: (req, status, kind, surface, keyId = null) =>
          recorded.push({ status, kind, surface, keyId, path: req.originalUrl }),
      },
      rateLimit,
      markUsed,
    });
    app = await createSurfaceApp('public', [TestModule], cfg, { middleware: [mw] });
  });
  afterAll(async () => app?.close());
  beforeEach(async () => {
    mode = 'observe';
    resetKeys();
    await cache.refresh();
    recorded.length = 0;
    markUsed.mockReset();
    clock += 120_000; // nuova finestra di rate limit per ogni test
  });

  const setMode = async (m: typeof mode) => {
    mode = m;
    await cache.refresh();
  };

  describe('preflight', () => {
    it('preflight senza chiave da origine ammessa → 204 con CORS', async () => {
      await http()
        .options('/public/scuole')
        .set('Origin', SITE)
        .set('Access-Control-Request-Headers', 'x-api-key')
        .expect(204)
        .expect('access-control-allow-origin', SITE)
        .expect('access-control-allow-headers', /X-Api-Key/i)
        .expect('access-control-allow-methods', 'GET, OPTIONS')
        .expect('access-control-max-age', '600')
        .expect('vary', /Origin/);
    });

    it('preflight risponde all\'unione delle origini di tutte le chiavi attive', async () => {
      await http().options('/public/scuole').set('Origin', OTHER_SITE).expect(204).expect('access-control-allow-origin', OTHER_SITE);
    });

    it('preflight da origine ignota → 204 senza Allow-Origin', async () => {
      const res = await http().options('/public/scuole').set('Origin', 'https://evil.example').expect(204);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('origini di chiavi revocate escluse', async () => {
      const res = await http().options('/public/scuole').set('Origin', 'https://vecchio.example').expect(204);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('preflight anche in enforce, senza registrazioni', async () => {
      await setMode('enforce');
      await http().options('/public/scuole').set('Origin', SITE).expect(204);
      expect(recorded).toEqual([]);
    });
  });

  describe('enforce', () => {
    beforeEach(() => setMode('enforce'));

    it('chiave e origine ammesse → 200 con CORS e Vary', async () => {
      const res = await http()
        .get('/public/scuole')
        .set('X-Api-Key', site.token)
        .set('Origin', SITE)
        .expect(200)
        .expect('access-control-allow-origin', SITE);
      expect(res.headers['vary']).toMatch(/Origin/);
      expect(res.headers['vary']).toMatch(/X-Api-Key/);
      expect(recorded).toEqual([]);
      expect(markUsed).toHaveBeenCalledWith(site.id);
    });

    it('senza chiave → 401 {errore} no-store, registrato no_key', async () => {
      const res = await http().get('/public/scuole').set('Origin', SITE).expect(401).expect('cache-control', 'no-store');
      expect(res.body).toEqual({ errore: expect.any(String) });
      expect(res.headers['access-control-allow-origin']).toBe(SITE);
      expect(recorded).toEqual([{ status: 401, kind: 'no_key', surface: 'public', keyId: null, path: '/public/scuole' }]);
    });

    it('chiave malformata → 401 unknown_key', async () => {
      await http().get('/public/scuole').set('X-Api-Key', 'vpa1p.nonvalida').set('Origin', SITE).expect(401);
      expect(recorded[0]).toMatchObject({ kind: 'unknown_key', status: 401 });
    });

    it('chiave privata sul pubblico → 401 unknown_key', async () => {
      await http().get('/public/scuole').set('X-Api-Key', site.token.replace('vpa1p.', 'vpa1s.')).set('Origin', SITE).expect(401);
      expect(recorded[0]).toMatchObject({ kind: 'unknown_key' });
    });

    it('segreto errato → 401, id della chiave registrato', async () => {
      await http().get('/public/scuole').set('X-Api-Key', `vpa1p.${site.id}.${other.secret}`).set('Origin', SITE).expect(401);
      expect(recorded[0]).toMatchObject({ kind: 'unknown_key', keyId: site.id });
    });

    it('id ignoto: il confronto del segreto viene eseguito comunque (tempo uniforme)', async () => {
      const snap = cache.snapshot();
      const spy = vi.fn((id: string, secret: string) => snap.verifySecret(id, secret));
      snapshotOverride = { ...snap, keys: snap.keys, allOrigins: snap.allOrigins, mode: snap.mode, verifySecret: spy };
      try {
        await http().get('/public/scuole').set('X-Api-Key', `vpa1p.${'A'.repeat(16)}.${site.secret}`).set('Origin', SITE).expect(401);
        expect(spy).toHaveBeenCalledWith('A'.repeat(16), site.secret);
      } finally {
        snapshotOverride = null;
      }
    });

    it('chiave revocata → 401', async () => {
      await http().get('/public/scuole').set('X-Api-Key', revoked.token).set('Origin', 'https://vecchio.example').expect(401);
    });

    it('chiave revocata dopo l\'avvio → 401 entro un refresh', async () => {
      await http().get('/public/scuole').set('X-Api-Key', site.token).set('Origin', SITE).expect(200);
      keys = keys.map((k) => (k.record.id === site.id ? { record: { ...k.record, status: 'revoked' }, secret: null } : k));
      await cache.refresh();
      await http().get('/public/scuole').set('X-Api-Key', site.token).set('Origin', SITE).expect(401);
    });

    it('403 porta comunque header CORS', async () => {
      const res = await http().get('/public/scuole').set('X-Api-Key', site.token).set('Origin', OTHER_SITE).expect(403).expect('cache-control', 'no-store');
      expect(res.headers['access-control-allow-origin']).toBe(OTHER_SITE);
      expect(recorded[0]).toMatchObject({ status: 403, kind: 'origin_not_allowed', keyId: site.id });
    });

    it('origine fuori dall\'unione → 403 senza Allow-Origin', async () => {
      const res = await http().get('/public/scuole').set('X-Api-Key', site.token).set('Origin', 'https://evil.example').expect(403).expect('cache-control', 'no-store');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('Origin null → 403', async () => {
      await http().get('/public/scuole').set('X-Api-Key', site.token).set('Origin', 'null').expect(403);
    });

    it('senza Origin: ammessa solo con uso server', async () => {
      await http().get('/public/scuole').set('X-Api-Key', site.token).expect(403);
      await http().get('/public/scuole').set('X-Api-Key', server.token).expect(200);
    });

    it('route inesistente sotto /public senza chiave → 401 (la chiave precede il routing)', async () => {
      await http().get('/public/inesistente').expect(401);
    });

    it('esenzioni esplicite: /public/healthz senza chiave e senza rate limit', async () => {
      expect([...PUBLIC_ACCESS_EXEMPT_PATHS]).toEqual(['/public/healthz', '/public/status']);
      for (let i = 0; i < 70; i++) await http().get('/public/healthz').expect(200);
      expect(recorded).toEqual([]);
    });

    it('esenzione case-sensitive: /public/HEALTHZ non e\' esente', async () => {
      await http().get('/public/HEALTHZ').expect(401);
    });

    it('route legacy fuori da /public: nessun middleware chiavi', async () => {
      await http().get('/scuole.php').expect(200, { legacy: true });
      expect(recorded).toEqual([]);
    });

    it('la query string non cambia la decisione', async () => {
      await http().get('/public/scuole?x=1').expect(401);
      expect(recorded[0]?.kind).toBe('no_key');
    });
  });

  describe('observe', () => {
    it('senza chiave → servita e osservata come no_key/401', async () => {
      await http().get('/public/scuole').set('Origin', SITE).expect(200).expect('access-control-allow-origin', SITE);
      expect(recorded).toEqual([{ status: 401, kind: 'no_key', surface: 'public', keyId: null, path: '/public/scuole' }]);
    });

    it('origine non ammessa → servita e osservata', async () => {
      await http().get('/public/scuole').set('X-Api-Key', site.token).set('Origin', 'https://evil.example').expect(200);
      expect(recorded[0]).toMatchObject({ status: 403, kind: 'origin_not_allowed', keyId: site.id });
    });

    it('chiave valida → nessuna osservazione', async () => {
      await http().get('/public/scuole').set('X-Api-Key', site.token).set('Origin', SITE).expect(200);
      expect(recorded).toEqual([]);
    });
  });

  describe('rate limit', () => {
    it('120/min per chiave → 429 no-store con Retry-After, registrato', async () => {
      for (let i = 0; i < 120; i++) await rateLimit.hit(keyBucket(site.id, LOCAL), 120, 60);
      const res = await http().get('/public/scuole').set('X-Api-Key', site.token).set('Origin', SITE).expect(429).expect('cache-control', 'no-store');
      expect(res.body).toEqual({ errore: expect.any(String) });
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(60);
      expect(res.headers['access-control-allow-origin']).toBe(SITE);
      expect(recorded.at(-1)).toMatchObject({ status: 429, kind: 'rate_limited', keyId: site.id });
    });

    it('60/min per IP senza chiave', async () => {
      for (let i = 0; i < 60; i++) await http().get('/public/scuole').expect(200);
      await http().get('/public/scuole').expect(429);
    });

    it('chiave con segreto errato conta sull\'IP, non sulla chiave', async () => {
      for (let i = 0; i < 120; i++) await rateLimit.hit(keyBucket(site.id, LOCAL), 120, 60);
      await http().get('/public/scuole').set('X-Api-Key', `vpa1p.${site.id}.${other.secret}`).set('Origin', SITE).expect(200);
    });

    it('stessa chiave da /24 diversi: contatori separati (nessun tetto globale per chiave)', async () => {
      for (let i = 0; i < 120; i++) await rateLimit.hit(keyBucket(site.id, '203.0.113.0/24'), 120, 60);
      const get = (xff: string) => http().get('/public/scuole').set('X-Api-Key', site.token).set('Origin', SITE).set('X-Forwarded-For', xff);
      await get('203.0.113.9').expect(429);
      await get('198.51.100.7').expect(200);
    });

    it('richiesta con chiave contata una sola volta (non anche nel bucket IP senza chiave)', async () => {
      for (let i = 0; i < 61; i++) await http().get('/public/scuole').set('X-Api-Key', site.token).set('Origin', SITE).expect(200);
      await http().get('/public/scuole').expect(200);
    });

    it('chiavi diverse hanno contatori separati', async () => {
      for (let i = 0; i < 120; i++) await rateLimit.hit(keyBucket(site.id, LOCAL), 120, 60);
      await http().get('/public/scuole').set('X-Api-Key', server.token).expect(200);
    });
  });
});
