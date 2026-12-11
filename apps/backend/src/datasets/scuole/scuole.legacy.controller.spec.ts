import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Module, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { ObservationsService } from '../../access/observations.service.js';
import { RateLimitService } from '../../access/rate-limit.service.js';
import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import { createSurfaceApp } from '../../http/create-surface-app.js';
import { ScuoleLegacyController } from './scuole.legacy.controller.js';
import { ScuoleQueryService } from './scuole.query.js';

// Nessun DB: osservazioni e rate limit sono fake; la riga scritta e' in scuole.legacy.integration.spec.ts.
const cfg = { trustedProxyCidrs: [] as string[] } as BootstrapConfig;
const GONE = { errore: 'Endpoint dismesso: usare /public/scuole con X-Api-Key' };

class FakeObservations {
  calls: { path: string; status: number; kind: string; surface: string; origin: string | undefined; referer: string | undefined }[] = [];
  recordRejection(req: import('express').Request, status: number, kind: string, surface: string): void {
    this.calls.push({ path: req.originalUrl, status, kind, surface, origin: req.headers.origin, referer: req.headers.referer });
  }
}
class FakeRateLimit {
  allow = true;
  buckets: [string, number, number][] = [];
  hit(bucket: string, limit: number, windowSec: number): Promise<boolean> {
    this.buckets.push([bucket, limit, windowSec]);
    return Promise.resolve(this.allow);
  }
  retryAfter(): number {
    return 17;
  }
}

describe('sensore legacy /scuole.php (controller)', () => {
  let app: INestApplication;
  const obs = new FakeObservations();
  const rl = new FakeRateLimit();
  const queryService = { search: vi.fn() };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    @Module({
      controllers: [ScuoleLegacyController],
      providers: [
        { provide: ObservationsService, useValue: obs },
        { provide: RateLimitService, useValue: rl },
        { provide: ScuoleQueryService, useValue: queryService },
      ],
    })
    class TestModule {}
    app = await createSurfaceApp('public', [TestModule], cfg);
  });
  afterAll(async () => {
    await app?.close();
  });
  beforeEach(() => {
    obs.calls = [];
    rl.buckets = [];
    rl.allow = true;
    queryService.search.mockClear();
  });

  it('risponde 410 senza dati, no-store, CORS *', async () => {
    const r = await http().get('/scuole.php?limit=5').set('Origin', 'https://altro.example').expect(410);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['access-control-allow-origin']).toBe('*');
    expect(r.body).toEqual(GONE);
  });

  it('anche /api/scuole.php', async () => {
    const r = await http().get('/api/scuole.php').expect(410);
    expect(r.body).toEqual(GONE);
  });

  it('header Deprecation e Link', () =>
    http().get('/scuole.php').expect('deprecation', 'true').expect('link', '</public/scuole>; rel="successor-version"'));

  it('HEAD → 410 senza body, con gli stessi header', async () => {
    const r = await http().head('/scuole.php').expect(410).expect('deprecation', 'true');
    expect(r.headers['access-control-allow-origin']).toBe('*');
    expect(r.text ?? '').toBe('');
  });

  it('non interroga il DB: il controller non dipende da ScuoleQueryService ne da DataSource', async () => {
    const deps = (Reflect.getMetadata('design:paramtypes', ScuoleLegacyController) ?? []) as unknown[];
    const injected = (Reflect.getMetadata('self:paramtypes', ScuoleLegacyController) ?? []) as { index: number; param: unknown }[];
    const all = [...deps, ...injected.map((i) => i.param)];
    expect(injected.map((i) => i.param)).toEqual(expect.arrayContaining([ObservationsService, RateLimitService]));
    expect(all).not.toContain(ScuoleQueryService);
    expect(all).not.toContain(DataSource);
    await http().get('/scuole.php');
    expect(queryService.search).not.toHaveBeenCalled();
  });

  it('registra ogni chiamata come legacy/public con origin e referer (query tolta da ObservationsService)', async () => {
    await http().get('/scuole.php?limit=5&secret=x').set('Origin', 'https://altro.example').set('Referer', 'https://altro.example/form');
    expect(obs.calls).toEqual([
      { path: '/scuole.php?limit=5&secret=x', status: 410, kind: 'legacy', surface: 'public', origin: 'https://altro.example', referer: 'https://altro.example/form' },
    ]);
  });

  it('OPTIONS → 204, CORS * e metodi, registrato come legacy 204', async () => {
    const r = await http().options('/scuole.php').set('Origin', 'https://altro.example').expect(204);
    expect(r.headers['access-control-allow-origin']).toBe('*');
    expect(r.headers['access-control-allow-methods']).toBe('GET, HEAD, OPTIONS');
    expect(obs.calls).toMatchObject([{ status: 204, kind: 'legacy' }]);
  });

  it('rate limit per IP troncato: bucket legacy separato, 60/min', async () => {
    await http().get('/scuole.php');
    expect(rl.buckets).toEqual([['legacy:ip:127.0.0.0/24', 60, 60]]);
  });

  it('oltre il limite: 429 {errore}, no-store, Retry-After, CORS *, registrato come rate_limited e non come legacy', async () => {
    rl.allow = false;
    const r = await http().get('/scuole.php').expect(429);
    expect(r.body).toEqual({ errore: 'troppe richieste' });
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['retry-after']).toBe('17');
    expect(r.headers['access-control-allow-origin']).toBe('*');
    expect(r.headers['deprecation']).toBeUndefined();
    expect(obs.calls).toMatchObject([{ status: 429, kind: 'rate_limited', surface: 'public' }]);
  });

  it('/SCUOLE.PHP → 404', async () => {
    await http().get('/SCUOLE.PHP').expect(404);
    expect(obs.calls).toEqual([]);
  });

  it('POST → 405 (hardening), mai 410', () => http().post('/scuole.php').expect(405));
});
