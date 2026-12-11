import { expect, test, type Page } from '@playwright/test';
import { API_URL, SITE, uniq } from '../fixtures/env';
import { goTo, loginAs, reloadUntilVisible } from '../fixtures/ui';

/** Riga della vista "Accessi non autorizzati" con tipo (etichetta della UI), status e path. */
function observationRow(page: Page, kindLabel: string, status: number, path: string) {
  return page
    .getByRole('table', { name: 'Accessi non autorizzati' })
    .getByRole('row')
    .filter({ hasText: kindLabel })
    .filter({ has: page.getByRole('cell', { name: String(status), exact: true }) })
    .filter({ has: page.getByRole('cell', { name: path, exact: true }) });
}

test('ogni rifiuto compare in "Accessi non autorizzati"', async ({ page, request }) => {
  const missing = `/private/${uniq('qualcosa')}`;
  // "/" codificato: rifiutato senza normalizzare (Playwright normalizza "%2e%2e" da solo, "%2f" no).
  const badPath = `/public/%2e%2e%2f${uniq('admin')}`;

  expect((await request.get(`${API_URL}${missing}`)).status()).toBe(404);
  expect((await request.get(`${API_URL}${badPath}`)).status()).toBe(400);
  expect((await request.post(`${API_URL}/public/scuole`)).status()).toBe(405);
  // Senza chiave: 401 in obbligatoria, servita ma registrata in osservazione.
  expect([200, 401]).toContain((await request.get(`${API_URL}/public/scuole?limit=1`, { headers: { Origin: SITE } })).status());

  await loginAs(page, 'e2e-admin');
  await goTo(page, 'Accessi non autorizzati');
  const expected: [label: string, status: number, path: string][] = [
    ['Indirizzo inesistente', 404, missing], // not_found
    ['Path non valido', 400, badPath], // bad_path
    ['Metodo non ammesso', 405, '/public/scuole'], // method_not_allowed
    ['Chiave mancante', 401, '/public/scuole'], // no_key
  ];
  for (const [label, status, path] of expected) {
    await reloadUntilVisible(page, observationRow(page, label, status, path));
  }
});
