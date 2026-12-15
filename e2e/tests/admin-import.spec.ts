import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { AdminApi } from '../fixtures/admin-api';
import { API_URL, FULL_ROWS, MIUR_MOCK, REDUCED_ROWS, uniq } from '../fixtures/env';
import { goTo, loginAs } from '../fixtures/ui';

/** Righe servite dall'API pubblica (chiave d'uso da server: vale in entrambe le modalita'). */
async function publicRows(request: APIRequestContext, token: string): Promise<number> {
  const res = await request.get(`${API_URL}/public/scuole?limit=1000`, { headers: { 'X-Api-Key': token } });
  expect(res.status()).toBe(200);
  return ((await res.json()) as unknown[]).length;
}

const historyRows = (page: Page) => page.getByRole('table', { name: /Storico import/ }).locator('tbody tr');

/** Click su «Aggiorna» finche' lo storico non ha `count` righe con la piu' recente nello stato atteso. */
async function waitForLatestRun(page: Page, count: number, status: string): Promise<void> {
  await expect(async () => {
    await page.getByRole('button', { name: 'Aggiorna' }).click();
    await expect(historyRows(page)).toHaveCount(count, { timeout: 2_000 });
    await expect(historyRows(page).first()).toContainText(status, { timeout: 2_000 });
  }).toPass({ timeout: 90_000, intervals: [1_000] });
}

async function historyCount(page: Page): Promise<number> {
  await expect(page.getByRole('button', { name: 'Aggiorna' })).toBeEnabled();
  // Storico vuoto: messaggio al posto della tabella.
  await expect(historyRows(page).first().or(page.getByText('Nessun import eseguito'))).toBeVisible();
  return historyRows(page).count();
}

test('login LDAP, configura fonte, importa, dashboard attiva', async ({ page }) => {
  await loginAs(page, 'e2e-admin');

  await goTo(page, 'Fonti');
  await page.getByLabel('URL della fonte MIUR').fill(`${MIUR_MOCK}/miur-full.json`);
  await page.getByRole('button', { name: 'Salva fonte' }).click();
  await expect(page.getByText('Fonte salvata')).toBeVisible();

  await goTo(page, 'Import');
  const before = await historyCount(page);
  await page.getByRole('button', { name: 'Importa ora' }).click();
  await expect(page.getByText('Import accodato')).toBeVisible();
  // Il global setup ha gia' attivato lo stesso file: nessuna nuova versione.
  await waitForLatestRun(page, before + 1, 'Invariato');
  await expect(historyRows(page).first()).toContainText(String(FULL_ROWS));

  await goTo(page, 'Cruscotto');
  await expect(page.getByRole('heading', { name: 'Scuole' })).toBeVisible();
  await expect(page.getByText(/nessun dato attivo/i)).toHaveCount(0);
  await expect(page.locator('.facts').getByText(String(FULL_ROWS), { exact: true })).toBeVisible();
});

test('file ridotto → in attesa di conferma → conferma → rollback → stesso file rifiutato', async ({ page, request }) => {
  const admin = await AdminApi.login();
  try {
    const { token } = await admin.createKey(uniq('import-check'), [], true);
    // Versione attiva di partenza: il file completo.
    expect(['succeeded', 'unchanged']).toContain((await admin.importFile('miur-full.json')).status);
    await expect.poll(() => publicRows(request, token)).toBe(FULL_ROWS);
    await admin.setSourceUrl(`${MIUR_MOCK}/miur-ridotto.json`);

    await loginAs(page, 'e2e-admin');
    await goTo(page, 'Import');
    const before = await historyCount(page);
    await page.getByRole('button', { name: 'Importa ora' }).click();
    await waitForLatestRun(page, before + 1, 'In attesa di conferma');
    await expect(historyRows(page).first()).toContainText(String(REDUCED_ROWS));
    // Sotto soglia: il pubblico continua a ricevere la versione completa.
    expect(await publicRows(request, token)).toBe(FULL_ROWS);
    await goTo(page, 'Cruscotto');
    await expect(page.getByText(/in attesa di conferma nella pagina Import/)).toBeVisible();

    await goTo(page, 'Import');
    await historyRows(page).first().getByRole('button', { name: 'Conferma versione' }).click();
    const confirm = page.getByRole('dialog', { name: 'Attivare la versione in attesa?' });
    await confirm.getByRole('button', { name: 'Attiva versione' }).click();
    await expect(page.getByText('Versione attivata')).toBeVisible();
    await expect.poll(() => publicRows(request, token)).toBe(REDUCED_ROWS);

    await page.getByRole('button', { name: 'Ripristina versione precedente' }).click();
    const rollback = page.getByRole('dialog', { name: 'Ripristinare la versione precedente?' });
    await expect(rollback).toContainText('non lo riattivano');
    await rollback.getByRole('button', { name: 'Ripristina' }).click();
    await expect(page.getByText('Versione precedente ripristinata')).toBeVisible();
    await expect.poll(() => publicRows(request, token)).toBe(FULL_ROWS);

    // La fonte pubblica ancora il file annullato: il prossimo import non lo riattiva.
    const again = await admin.importFile('miur-ridotto.json');
    expect(again.status).toBe('rejected');
    expect(await publicRows(request, token)).toBe(FULL_ROWS);
    await page.getByRole('button', { name: 'Aggiorna' }).click();
    await expect(historyRows(page).first()).toContainText('Rifiutato (ripristinato)');
  } finally {
    await admin.setSourceUrl(`${MIUR_MOCK}/miur-full.json`).catch(() => undefined);
    await admin.dispose();
  }
});

test('viewer non vede azioni di modifica', async ({ page }) => {
  await loginAs(page, 'e2e-viewer');
  await expect(page.locator('.sidebar__user')).toContainText('sola lettura');

  await goTo(page, 'Import');
  await expect(page.getByRole('button', { name: 'Aggiorna' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Importa ora' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ripristina versione precedente' })).toHaveCount(0);

  await goTo(page, 'Fonti');
  await expect(page.getByLabel('URL della fonte MIUR')).toHaveAttribute('readonly', '');
  await expect(page.getByRole('button', { name: 'Salva fonte' })).toHaveCount(0);

  await goTo(page, 'Chiavi pubbliche');
  await expect(page.getByRole('button', { name: 'Crea chiave' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Mostra chiave/ })).toHaveCount(0);

  await goTo(page, 'Accessi non autorizzati');
  await expect(page.getByText(/^Attuale:/)).toBeVisible();
  await expect(page.getByRole('button', { name: /Passa a obbligatoria|Torna a osservazione/ })).toHaveCount(0);
});
