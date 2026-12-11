import { expect, test, type ConsoleMessage, type Page } from '@playwright/test';
import { AdminApi } from '../fixtures/admin-api';
import { API_URL, OTHER_SITE, SITE, uniq } from '../fixtures/env';

interface FetchOutcome {
  ok: boolean;
  status?: number;
  rows?: number;
  first?: Record<string, unknown>;
  error?: string;
}

/**
 * Pagina servita "da" origin (route intercettata: nessun server, ma per il browser e'
 * un'origine https vera) che chiama l'API come il componente Select di form.io: GET
 * con l'header X-Api-Key, quindi con preflight CORS.
 */
async function openSitePage(page: Page, origin: string, token: string): Promise<void> {
  // In produzione sito e API sono entrambi pubblici; qui api.e2e.test risolve su un IP
  // privato della rete dello stack e Chromium (Local Network Access) chiederebbe un
  // permesso all'utente per le richieste pubblico -> locale: concesso, come farebbe lui.
  await page.context().grantPermissions(['local-network-access'], { origin });
  await page.route(`${origin}/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><meta charset="utf-8"><title>Sito di prova</title></head><body>
<script>
window.loadScuole = async () => {
  try {
    const res = await fetch(${JSON.stringify(`${API_URL}/public/scuole?limit=100&skip=0&sort=nome_scuola`)}, {
      headers: { 'X-Api-Key': ${JSON.stringify(token)} },
    });
    const body = await res.json();
    return { ok: res.ok, status: res.status, rows: body.length, first: body[0] };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
};
</script></body></html>`,
    }),
  );
  await page.goto(`${origin}/form`);
}

/** Preflight visti dal network service di Chromium (non esposti come request di Playwright). */
async function trackPreflights(page: Page): Promise<{ url: string; status?: number }[]> {
  const seen: { id: string; url: string; status?: number }[] = [];
  const cdp = await page.context().newCDPSession(page);
  cdp.on('Network.requestWillBeSent', (e) => {
    if (e.request.method === 'OPTIONS') seen.push({ id: e.requestId, url: e.request.url });
  });
  cdp.on('Network.responseReceived', (e) => {
    const s = seen.find((p) => p.id === e.requestId);
    if (s) s.status = e.response.status;
  });
  await cdp.send('Network.enable');
  return seen;
}

function collectConsole(page: Page): ConsoleMessage[] {
  const messages: ConsoleMessage[] = [];
  page.on('console', (m) => messages.push(m));
  return messages;
}

test('form.io: preflight + GET da browser su pagina dell’origine ammessa', async ({ page, request }) => {
  const admin = await AdminApi.login();
  try {
    const { token } = await admin.createKey(uniq('formio'), [SITE], false);
    // In obbligatoria il CORS e la chiave sono davvero necessari.
    await admin.setMode('enforce');
    // Configurazione gia' riletta dal backend (chiave e origine note) prima di aprire il browser.
    await expect
      .poll(async () => {
        const res = await request.get(`${API_URL}/public/scuole?limit=1`, { headers: { 'X-Api-Key': token, Origin: SITE } });
        return `${res.status()} ${res.headers()['access-control-allow-origin']}`;
      })
      .toBe(`200 ${SITE}`);
    const consoleMessages = collectConsole(page);
    const preflights = await trackPreflights(page);
    await openSitePage(page, SITE, token);

    const outcome = await page.evaluate(() => (window as unknown as { loadScuole: () => Promise<FetchOutcome> }).loadScuole());
    expect(outcome, outcome.error).toMatchObject({ ok: true, status: 200 });
    expect(outcome.rows).toBeGreaterThan(0);
    expect(outcome.first).toHaveProperty('label');
    expect(outcome.first).toHaveProperty('value');
    expect(preflights.some((p) => p.url.startsWith(`${API_URL}/public/scuole`) && p.status === 204)).toBe(true);
    const errors = consoleMessages.filter((m) => m.type() === 'error').map((m) => m.text());
    expect(errors.filter((t) => /CORS|Access-Control/i.test(t))).toEqual([]);
  } finally {
    await admin.setMode('observe');
    await admin.dispose();
  }
});

test('origine non ammessa da browser → bloccata in obbligatoria', async ({ page, request }) => {
  const admin = await AdminApi.login();
  try {
    const { token } = await admin.createKey(uniq('solo-sito'), [SITE], false);
    await admin.setMode('enforce');
    // Fuori dal browser la risposta e' 403 (origine non ammessa per la chiave), senza header CORS.
    await expect
      .poll(async () => (await request.get(`${API_URL}/public/scuole`, { headers: { 'X-Api-Key': token, Origin: OTHER_SITE } })).status())
      .toBe(403);
    const res = await request.get(`${API_URL}/public/scuole`, { headers: { 'X-Api-Key': token, Origin: OTHER_SITE } });
    expect(res.headers()['access-control-allow-origin']).toBeUndefined();

    // Dal browser la fetch fallisce: il preflight non ammette l'origine.
    const consoleMessages = collectConsole(page);
    await openSitePage(page, OTHER_SITE, token);
    const outcome = await page.evaluate(() => (window as unknown as { loadScuole: () => Promise<FetchOutcome> }).loadScuole());
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/TypeError/);
    await expect
      // Bloccata dal CORS (nessun Access-Control-Allow-Origin per questa origine), non da altro.
      .poll(() => consoleMessages.some((m) => m.type() === 'error' && /CORS policy/i.test(m.text()) && /Access-Control-Allow-Origin/.test(m.text())))
      .toBe(true);
  } finally {
    await admin.setMode('observe');
    await admin.dispose();
  }
});

test('parametri form.io ignoti accettati', async ({ request }) => {
  const admin = await AdminApi.login();
  try {
    const { token } = await admin.createKey(uniq('server'), [], true);
    const auth = { 'X-Api-Key': token };
    const res = await request.get(`${API_URL}/public/scuole?limit=100&skip=0&sort=x&select=label,value`, { headers: auth });
    expect(res.status()).toBe(200);
    expect(Array.isArray(await res.json())).toBe(true);
    // HEAD (form.io/proxy di cache) servito come GET senza body.
    expect((await request.head(`${API_URL}/public/scuole?skip=0`, { headers: auth })).status()).toBe(200);
  } finally {
    await admin.dispose();
  }
});
