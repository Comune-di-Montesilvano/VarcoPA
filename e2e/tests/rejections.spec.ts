import { expect, request as newRequest, test, type Page } from '@playwright/test';
import { AdminApi } from '../fixtures/admin-api';
import { ADMIN_URL, API_URL, uniq } from '../fixtures/env';
import { goTo, loginAs, reloadUntilVisible } from '../fixtures/ui';

/**
 * Riga della vista "Accessi non autorizzati" con tipo (etichetta della UI), status e
 * un valore registrato unico di questo test (origine o referer): la riga prova che
 * proprio la richiesta del test e' stata registrata, non una di altri test o retry.
 */
function observationRow(page: Page, kindLabel: string, status: number, unique: string) {
  return page
    .getByRole('table', { name: 'Accessi non autorizzati' })
    .getByRole('row')
    .filter({ hasText: kindLabel })
    .filter({ has: page.getByRole('cell', { name: String(status), exact: true }) })
    .filter({ has: page.getByRole('cell', { name: unique, exact: true }) });
}

const origin = () => `https://${uniq('rej')}.example`;

test('ogni rifiuto compare in "Accessi non autorizzati"', async ({ page, request }) => {
  const admin = await AdminApi.login();
  try {
    // Osservazione (attesa finche' il listener pubblico la applica): la richiesta
    // senza chiave e' servita (200) e registrata con lo status che avrebbe in obbligatoria.
    await admin.setMode('observe');
  } finally {
    await admin.dispose();
  }
  const o = { notFound: origin(), badPath: origin(), method: origin(), noKey: origin() };

  expect((await request.get(`${API_URL}/private/qualcosa`, { headers: { Origin: o.notFound } })).status()).toBe(404);
  // "/" codificato: rifiutato senza normalizzare (Playwright normalizza "%2e%2e" da solo, "%2f" no).
  expect((await request.get(`${API_URL}/public/%2e%2e%2fadmin`, { headers: { Origin: o.badPath } })).status()).toBe(400);
  expect((await request.post(`${API_URL}/public/scuole`, { headers: { Origin: o.method } })).status()).toBe(405);
  expect((await request.get(`${API_URL}/public/scuole?limit=1`, { headers: { Origin: o.noKey } })).status()).toBe(200);

  await loginAs(page, 'e2e-admin');
  await goTo(page, 'Accessi non autorizzati');
  const expected: [label: string, status: number, origin: string][] = [
    ['Indirizzo inesistente', 404, o.notFound], // not_found
    ['Path non valido', 400, o.badPath], // bad_path
    ['Metodo non ammesso', 405, o.method], // method_not_allowed
    ['Chiave mancante', 401, o.noKey], // no_key
  ];
  for (const [label, status, unique] of expected) {
    await reloadUntilVisible(page, observationRow(page, label, status, unique));
  }
});

test('utente LDAP senza gruppo mappato: login rifiutato e registrato', async ({ page }) => {
  // e2e-nogroup esiste nella directory con password valida (quella del viewer) ma in
  // nessun gruppo di LDAP_GROUP_ROLES. Referer unico: identifica la riga di questo test.
  const referer = `${ADMIN_URL}/${uniq('nogroup')}`;
  const ctx = await newRequest.newContext({ extraHTTPHeaders: { Origin: ADMIN_URL, Referer: referer } });
  try {
    const password = process.env['E2E_VIEWER_PASSWORD'] ?? '';
    const res = await ctx.post(`${ADMIN_URL}/api/admin/auth/login`, { data: { username: 'e2e-nogroup', password } });
    expect(res.status()).toBe(401);
    expect(await res.json()).toEqual({ errore: 'credenziali non valide' });
  } finally {
    await ctx.dispose();
  }

  await loginAs(page, 'e2e-admin');
  await goTo(page, 'Accessi non autorizzati');
  const row = observationRow(page, 'Login fallito', 401, referer);
  await reloadUntilVisible(page, row);
  await expect(row).toContainText('Admin');
  await expect(row).toContainText('/api/admin/auth/login');
});
