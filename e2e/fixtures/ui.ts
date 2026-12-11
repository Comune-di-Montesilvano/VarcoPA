import { expect, type Locator, type Page } from '@playwright/test';
import { ADMIN_URL, passwordOf, type E2eUser } from './env';

/** Login dalla pagina della console con le credenziali della LDAP di prova (ldaps). */
export async function loginAs(page: Page, user: E2eUser): Promise<void> {
  await page.goto(`${ADMIN_URL}/`);
  await page.getByLabel('Utente').fill(user);
  await page.getByLabel('Password').fill(passwordOf(user));
  await page.getByRole('button', { name: 'Accedi' }).click();
  await expect(nav(page)).toBeVisible();
  await expect(page.locator('.sidebar__user')).toContainText(user);
}

/** Barra di navigazione della console. */
export function nav(page: Page): Locator {
  return page.getByRole('navigation', { name: 'Sezioni' });
}

/** Voce di menu della console (etichette di App.tsx). */
export async function goTo(page: Page, label: string): Promise<void> {
  await nav(page).getByRole('link', { name: label, exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: label })).toBeVisible();
}

/**
 * Le osservazioni sono scritte a blocchi (ogni 10 s): ricarica la pagina finche'
 * il locator non compare.
 */
export async function reloadUntilVisible(page: Page, locator: Locator, timeout = 45_000): Promise<void> {
  await expect(async () => {
    await page.reload();
    await expect(locator).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout, intervals: [2_000] });
}
