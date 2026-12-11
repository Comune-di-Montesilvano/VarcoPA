import { expect, test } from '@playwright/test';
import { ADMIN_DIRECT_URL, ADMIN_URL, API_URL, PUBLIC_DIRECT_URL } from '../fixtures/env';

const ADMIN_PATHS = ['/api/admin/auth/me', '/api/admin/public-keys', '/API/ADMIN/auth/me', '/api/admin/access/mode'];

test('API admin non raggiungibili dal listener pubblico', async ({ request }) => {
  // Attraverso il proxy (come da Internet) e direttamente sulla rete interna.
  for (const base of [API_URL, PUBLIC_DIRECT_URL]) {
    for (const p of ADMIN_PATHS) {
      expect([400, 404], `${base}${p}`).toContain((await request.get(`${base}${p}`)).status());
    }
    // Nemmeno il login (unica route anonima del listener admin).
    expect([400, 404, 405], `${base} login`).toContain(
      (await request.post(`${base}/api/admin/auth/login`, { data: { username: 'e2e-admin', password: 'x' } })).status(),
    );
  }
});

test('frontend admin non inoltra /api/ diversi da /api/admin/', async ({ request }) => {
  for (const base of [ADMIN_URL, ADMIN_DIRECT_URL]) {
    for (const p of ['/api/public/scuole', '/api/scuole.php', '/api/public/healthz']) {
      const res = await request.get(`${base}${p}`);
      expect(res.status(), `${base}${p}`).toBe(404);
      expect(await res.json()).toEqual({ errore: 'non trovato' });
    }
  }
  // Le API admin invece passano (401 senza sessione, non 404).
  expect((await request.get(`${ADMIN_URL}/api/admin/auth/me`)).status()).toBe(401);
});

test('varianti codificate di /public/scuole non arrivano ai dati senza il controllo della chiave', async ({ request }) => {
  // In osservazione /public/scuole senza chiave risponde 200: se una variante arrivasse
  // all'handler aggirando il middleware chiavi, risponderebbe 200 anche lei.
  const variants = ['/%70ublic/scuole', '/public/%73cuole', '/%70%75%62%6c%69%63/%73%63%75%6f%6c%65', '/PUBLIC/scuole'];
  for (const base of [API_URL, PUBLIC_DIRECT_URL]) {
    for (const p of variants) {
      expect([400, 404], `${base}${p}`).toContain((await request.get(`${base}${p}`)).status());
    }
  }
});
