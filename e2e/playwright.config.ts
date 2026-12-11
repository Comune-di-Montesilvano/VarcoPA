import { defineConfig, devices } from '@playwright/test';

// Gira solo dentro il container di e2e/run.sh, sulla rete dello stack varcopa-e2e.
// Fiducia TLS:
// - Node (request, global-setup): CA di test in NODE_EXTRA_CA_CERTS, verifica completa;
// - Chromium: nessun ignoreHTTPSErrors; si fida della sola chiave del certificato del
//   proxy di prova (SPKI calcolato da run.sh). Le pagine delle origini dei siti
//   (https://sito.e2e.test ...) sono servite da route intercettate, senza rete.
const edgeSpki = process.env['E2E_EDGE_SPKI'];
if (!edgeSpki) throw new Error('E2E_EDGE_SPKI non impostata: lanciare la suite con bash e2e/run.sh');

export default defineConfig({
  testDir: './tests',
  globalSetup: './global-setup.ts',
  outputDir: 'test-results',
  // Stack condiviso (modalita' di accesso, versione attiva del dataset): un worker solo.
  workers: 1,
  fullyParallel: false,
  retries: process.env['CI'] ? 1 : 0,
  forbidOnly: !!process.env['CI'],
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    locale: 'it-IT',
    timezoneId: 'Europe/Rome',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          args: [`--ignore-certificate-errors-spki-list=${edgeSpki}`, '--dns-prefetch-disable'],
        },
      },
    },
  ],
});
