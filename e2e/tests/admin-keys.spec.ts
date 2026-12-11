import { expect, test, type Page } from '@playwright/test';
import { AdminApi } from '../fixtures/admin-api';
import { API_URL, SITE, uniq } from '../fixtures/env';
import { goTo, loginAs } from '../fixtures/ui';

/** Crea una chiave dalla console e ne legge il token dal dialogo mostrato alla creazione. */
async function createKeyFromUi(page: Page, name: string, origin: string): Promise<string> {
  await goTo(page, 'Chiavi pubbliche');
  await page.getByLabel('Nome').fill(name);
  await page.getByLabel('Origini ammesse').fill(origin);
  await page.getByRole('button', { name: 'Crea chiave' }).click();
  const dialog = page.getByRole('dialog', { name: `Chiave «${name}»` });
  const token = await dialog.getByLabel('Chiave pubblica').inputValue();
  expect(token).not.toBe('');
  await dialog.getByRole('button', { name: 'Ho copiato la chiave, chiudi' }).click();
  await expect(dialog).toHaveCount(0);
  const row = page.getByRole('row').filter({ hasText: name });
  await expect(row).toContainText(origin);
  await expect(row).toContainText('Attiva');
  return token;
}

test('crea chiave, il token funziona sull’API pubblica dall’origine ammessa', async ({ page, request }) => {
  const admin = await AdminApi.login();
  try {
    await loginAs(page, 'e2e-admin');
    const token = await createKeyFromUi(page, uniq('sito'), SITE);
    // Obbligatoria: solo una chiave valida passa (in osservazione passerebbe qualunque token).
    await admin.setMode('enforce');
    const get = (key: string) => request.get(`${API_URL}/public/scuole`, { headers: { 'X-Api-Key': key, Origin: SITE } });

    const res = await get(token);
    expect(res.status()).toBe(200);
    expect(res.headers()['access-control-allow-origin']).toBe(SITE);
    expect(((await res.json()) as unknown[]).length).toBeGreaterThan(0);

    // Controllo negativo: id della chiave giusto, primo carattere del segreto cambiato
    // (formato ancora valido: e' il segreto a essere rifiutato).
    const dot = token.lastIndexOf('.') + 1;
    const corrupted = `${token.slice(0, dot)}${token[dot] === 'A' ? 'B' : 'A'}${token.slice(dot + 1)}`;
    expect((await get(corrupted)).status()).toBe(401);
  } finally {
    await admin.setMode('observe');
    await admin.dispose();
  }
});

test('revoca chiave → 401 in modalità obbligatoria', async ({ page, request }) => {
  const admin = await AdminApi.login();
  try {
    await admin.setMode('observe');
    await loginAs(page, 'e2e-admin');
    const name = uniq('da-revocare');
    const token = await createKeyFromUi(page, name, SITE);
    const get = () => request.get(`${API_URL}/public/scuole`, { headers: { 'X-Api-Key': token, Origin: SITE } });

    // Modalita' obbligatoria dalla console, con conferma.
    await goTo(page, 'Accessi non autorizzati');
    await page.getByRole('button', { name: 'Passa a obbligatoria' }).click();
    await page.getByRole('dialog', { name: 'Rendere obbligatorie le chiavi?' }).getByRole('button', { name: 'Attiva obbligatoria' }).click();
    await expect(page.getByText('Modalità impostata: Obbligatoria.')).toBeVisible();
    // Obbligatoria: senza chiave 401, con la chiave valida 200.
    await expect.poll(async () => (await request.get(`${API_URL}/public/scuole`, { headers: { Origin: SITE } })).status()).toBe(401);
    expect((await get()).status()).toBe(200);

    await goTo(page, 'Chiavi pubbliche');
    await page.getByRole('button', { name: `Revoca ${name}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `Revocare «${name}»?` });
    await dialog.getByRole('button', { name: /^Revoca (chiave|comunque)$/ }).click();
    await expect(page.getByText(`Chiave «${name}» revocata.`)).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: name })).toContainText('Revocata');

    await expect.poll(async () => (await get()).status()).toBe(401);
  } finally {
    await admin.setMode('observe');
    await admin.dispose();
  }
});
