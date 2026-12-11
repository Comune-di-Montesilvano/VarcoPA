import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { AdminApi } from '../fixtures/admin-api';
import { API_URL, uniq } from '../fixtures/env';
import { goTo, loginAs, reloadUntilVisible } from '../fixtures/ui';

const LEGACY_MESSAGE = 'Endpoint dismesso: usare /public/scuole con X-Api-Key';

/** Chiamata di un vecchio client da un'origine unica del test. */
async function legacyCall(request: APIRequestContext, origin: string): Promise<void> {
  const res = await request.get(`${API_URL}/scuole.php?provincia=PE`, { headers: { Origin: origin } });
  expect(res.status()).toBe(410);
  expect(res.headers()['access-control-allow-origin']).toBe('*');
}

async function legacyRow(page: Page, origin: string) {
  await loginAs(page, 'e2e-admin');
  await goTo(page, 'Client legacy');
  const row = page.getByRole('table', { name: 'Client legacy' }).getByRole('row').filter({ hasText: origin });
  await reloadUntilVisible(page, row);
  return row;
}

test('/scuole.php registra la chiamata e compare in "Client legacy" con l’origine CORS', async ({ page, request }) => {
  const origin = `https://${uniq('legacy')}.example`;
  await legacyCall(request, origin);
  await legacyCall(request, origin);

  const row = await legacyRow(page, origin);
  await expect(row).toContainText('/scuole.php');
  const calls = Number((await row.locator('td.num').innerText()).replace(/\D/g, ''));
  expect(calls).toBeGreaterThanOrEqual(2);
});

test('censisci aggiunge l’origine a una chiave', async ({ page, request }) => {
  const admin = await AdminApi.login();
  try {
    const keyName = uniq('sito-legacy');
    const { record } = await admin.createKey(keyName, [], false);
    const origin = `https://${uniq('censisci')}.example`;
    await legacyCall(request, origin);

    const row = await legacyRow(page, origin);
    await row.getByRole('button', { name: `Censisci ${origin}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Censisci origine' });
    await dialog.getByLabel('Chiave esistente').check();
    await dialog.getByLabel('Chiave', { exact: true }).selectOption(record.id);
    await dialog.getByRole('button', { name: 'Censisci', exact: true }).click();
    await expect(page.getByText(`Origine aggiunta alla chiave «${keyName}».`)).toBeVisible();

    const updated = (await admin.keys()).find((k) => k.id === record.id);
    expect(updated?.origins).toEqual([origin]);
    await goTo(page, 'Chiavi pubbliche');
    await expect(page.getByRole('row').filter({ hasText: keyName })).toContainText(origin);
  } finally {
    await admin.dispose();
  }
});

test('/scuole.php risponde 410 senza dati', async ({ request }) => {
  for (const path of ['/scuole.php?provincia=PE', '/api/scuole.php?provincia=PE']) {
    const r = await request.get(`${API_URL}${path}`);
    expect(r.status()).toBe(410);
    expect(await r.json()).toEqual({ errore: LEGACY_MESSAGE });
  }
});
