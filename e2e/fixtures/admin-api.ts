import { expect, request, type APIRequestContext, type APIResponse } from '@playwright/test';
import { ADMIN_URL, API_URL, MIUR_MOCK, passwordOf, type E2eUser } from './env';

export interface PublicKeyRecord {
  id: string;
  name: string;
  origins: string[];
  allowServer: boolean;
  status: 'active' | 'revoked';
}

export interface ImportRun {
  id: string;
  status: 'running' | 'succeeded' | 'pending_confirmation' | 'unchanged' | 'rejected' | 'failed';
  rows: number | null;
  error: string | null;
  versionId: string | null;
  versionStatus: string | null;
}

export interface Source {
  dataset: string;
  url: string;
  cron: string;
  enabled: boolean;
  minRatio: number;
}

async function ok<T>(res: APIResponse, what: string): Promise<T> {
  if (!res.ok()) throw new Error(`${what}: HTTP ${res.status()} ${await res.text()}`);
  const text = await res.text();
  return (text === '' ? undefined : JSON.parse(text)) as T;
}

/**
 * Client delle API admin per preparare lo stato dei test, attraverso lo stesso
 * percorso del browser (proxy TLS -> nginx di frontend-admin -> listener admin):
 * Origin = ADMIN_ORIGIN, cookie di sessione Secure.
 */
export class AdminApi {
  private constructor(private readonly ctx: APIRequestContext) {}

  static async login(user: E2eUser = 'e2e-admin'): Promise<AdminApi> {
    const ctx = await request.newContext({
      baseURL: `${ADMIN_URL}/api/admin/`,
      extraHTTPHeaders: { Origin: ADMIN_URL },
    });
    await ok(await ctx.post('auth/login', { data: { username: user, password: passwordOf(user) } }), `login ${user}`);
    return new AdminApi(ctx);
  }

  async dispose(): Promise<void> {
    await this.ctx.dispose();
  }

  /**
   * Imposta la modalita' di accesso e attende che il listener pubblico la applichi
   * (cache riletta su access:changed): una richiesta senza chiave riceve 401 solo in
   * obbligatoria; in osservazione e' servita (200, o 503 finche' non c'e' un dataset
   * attivo, come al primo avvio nel global setup).
   */
  async setMode(mode: 'observe' | 'enforce'): Promise<void> {
    await ok(await this.ctx.put('access/mode', { data: { mode } }), `modalita' ${mode}`);
    await expect
      .poll(async () => (await this.ctx.get(`${API_URL}/public/scuole?limit=1`)).status() === 401, {
        message: `modalita' ${mode} non applicata dal listener pubblico`,
        intervals: [250, 500, 1_000],
      })
      .toBe(mode === 'enforce');
  }

  async createKey(name: string, origins: string[], allowServer: boolean): Promise<{ record: PublicKeyRecord; token: string }> {
    return ok(await this.ctx.post('public-keys', { data: { name, origins, allowServer } }), `crea chiave ${name}`);
  }

  async keys(): Promise<PublicKeyRecord[]> {
    return ok(await this.ctx.get('public-keys'), 'elenco chiavi');
  }

  async revokeKey(id: string): Promise<void> {
    await ok(await this.ctx.post(`public-keys/${id}/revoke`), `revoca ${id}`);
  }

  async setSourceUrl(url: string): Promise<Source> {
    const [current] = await ok<Source[]>(await this.ctx.get('sources'), 'fonti');
    if (!current) throw new Error('fonte scuole assente');
    return ok(
      await this.ctx.put('sources/scuole', { data: { url, cron: current.cron, enabled: current.enabled, minRatio: current.minRatio } }),
      'salva fonte',
    );
  }

  async runs(): Promise<ImportRun[]> {
    return ok(await this.ctx.get('imports/scuole'), 'storico import');
  }

  /** Import manuale dal file del mock indicato; attende la fine dell'esecuzione nuova. */
  async importFile(file: 'miur-full.json' | 'miur-ridotto.json'): Promise<ImportRun> {
    await this.setSourceUrl(`${MIUR_MOCK}/${file}`);
    const before = new Set((await this.runs()).map((r) => r.id));
    await ok(await this.ctx.post('imports/scuole/run'), 'import manuale');
    let done: ImportRun | undefined;
    await expect
      .poll(
        async () => {
          done = (await this.runs()).find((r) => !before.has(r.id) && r.status !== 'running');
          return done?.status;
        },
        { message: `import di ${file} non terminato`, timeout: 90_000, intervals: [1_000] },
      )
      .toBeDefined();
    return done as ImportRun;
  }

  async confirm(versionId: string): Promise<void> {
    await ok(await this.ctx.post(`imports/scuole/versions/${versionId}/confirm`), 'conferma versione');
  }

  async rollback(): Promise<void> {
    await ok(await this.ctx.post('imports/scuole/rollback'), 'rollback');
  }
}
