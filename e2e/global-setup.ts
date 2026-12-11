import { setTimeout as delay } from 'node:timers/promises';
import { AdminApi } from './fixtures/admin-api';
import { ADMIN_URL, API_URL } from './fixtures/env';

/** Attende che url risponda con lo status atteso (stack appena avviato). */
async function waitFor(url: string, status: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status === status) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = `${(err as Error).message} ${String((err as { cause?: unknown }).cause ?? '')}`;
    }
    await delay(2_000);
  }
  throw new Error(`${url} non pronto dopo ${timeoutMs / 1000}s (${last})`);
}

/**
 * Stack raggiungibile attraverso il proxy TLS (fetch di Node con la CA di test in
 * NODE_EXTRA_CA_CERTS: la catena e' verificata davvero) e stato di partenza
 * comune: modalita' osservazione, dataset scuole attivo dal file completo del mock
 * MIUR. Ogni test che cambia lo stato lo prepara da se'.
 */
export default async function globalSetup(): Promise<void> {
  await waitFor(`${API_URL}/public/healthz`, 204, 120_000);
  await waitFor(`${ADMIN_URL}/`, 200, 60_000);

  const admin = await AdminApi.login('e2e-admin');
  try {
    await admin.setMode('observe');
    const run = await admin.importFile('miur-full.json');
    // unchanged: stack riusato con il file completo gia' attivo.
    if (run.status !== 'succeeded' && run.status !== 'unchanged') throw new Error(`import iniziale: ${run.status} ${run.error ?? ''}`);
  } finally {
    await admin.dispose();
  }
}
