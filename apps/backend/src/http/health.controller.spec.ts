import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { ConfigCache } from '../access/config-cache.js';
import { createPublicAccessMiddleware } from '../access/public-access.middleware.js';
import { RateLimitService } from '../access/rate-limit.service.js';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { createSurfaceApp } from './create-surface-app.js';
import { HealthModule } from './health.controller.js';
import { modulesFor } from './surface-modules.js';

const cfg = { trustedProxyCidrs: [] as string[] } as BootstrapConfig;

describe('GET /public/healthz (healthcheck del compose)', () => {
  let app: INestApplication;
  const recorded: number[] = [];
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    // Modalita' obbligatoria, nessuna chiave: ogni altra /public/* sarebbe 401.
    const cache = new ConfigCache({ load: () => Promise.resolve({ mode: 'enforce', keys: [] }) });
    await cache.refresh();
    const mw = createPublicAccessMiddleware({
      snapshot: () => cache.snapshot(),
      observations: { recordRejection: (_req, status) => recorded.push(status) },
      rateLimit: new RateLimitService(null, () => 1_800_000_000_000),
      markUsed: () => undefined,
    });
    app = await createSurfaceApp('public+private', [HealthModule], cfg, { middleware: [mw] });
  });
  afterAll(async () => app?.close());

  it('montato sul listener pubblico', () => {
    expect(modulesFor('public')).toContain(HealthModule);
  });

  it('204 senza body, senza chiave anche in modalita\' obbligatoria', async () => {
    const res = await http().get('/public/healthz').expect(204);
    expect(res.text).toBe('');
    expect(recorded).toEqual([]);
  });

  it('mai rate limited ne\' osservato', async () => {
    for (let i = 0; i < 70; i++) await http().get('/public/healthz').expect(204);
    expect(recorded).toEqual([]);
  });

  it('il resto di /public resta protetto', async () => {
    await http().get('/public/scuole').expect(401);
    expect(recorded).toEqual([401]);
  });

  it('GET /public/status: versione, senza chiave, mai rate limited ne\' osservato', async () => {
    const before = recorded.length;
    process.env['APP_VERSION'] = 'v9.8.7';
    try {
      for (let i = 0; i < 70; i++) {
        const res = await http().get('/public/status').expect(200);
        expect(res.body).toEqual({ status: 'ok', version: 'v9.8.7' });
        expect(res.headers['cache-control']).toBe('no-store');
      }
    } finally {
      delete process.env['APP_VERSION'];
    }
    expect(recorded.length).toBe(before);
  });

  it('solo GET/HEAD: POST rifiutato dall\'hardening', async () => {
    await http().head('/public/healthz').expect(204);
    await http().post('/public/healthz').expect(405);
  });
});
