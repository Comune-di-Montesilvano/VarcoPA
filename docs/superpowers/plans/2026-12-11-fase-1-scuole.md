# VarcoPA Fase 1 (scuole) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mettere in esercizio VarcoPA con `GET /public/scuole`, sensore legacy `/scuole.php`, import MIUR versionato, chiavi pubbliche con origini, admin LDAP minimale, CI/CD — abbastanza per spegnere `comune-api-proxy`.

**Architecture:** Monorepo pnpm (NestJS 12 ESM backend + worker dallo stesso codice, React admin servito da nginx). Il backend avvia un'app Nest distinta per ogni listener (public/private/admin) che monta solo i moduli del proprio ruolo; un check allo startup rifiuta controller senza ruolo dichiarato. Dataset in Postgres con righe versionate e puntatore alla versione attiva; import come job BullMQ nel servizio `worker`.

**Tech Stack:** Node 26 (`node:26-alpine` pinnato per digest), NestJS 12, TypeORM 1.x, Postgres 18, Redis 8, BullMQ, Vitest 5 + swc + supertest, React 19 + Vite 8, nginx unprivileged, pnpm (stessa versione `packageManager` di ComunicaPA).

**Spec:** `docs/superpowers/specs/2026-12-11-varcopa-design.md`

## Global Constraints

- Tutti i comandi girano in Docker: `docker compose run --rm backend <cmd>` (override dev attivo via `COMPOSE_FILE` in `.env`). Nessun Node/pnpm sull'host.
- ESM ovunque (`"type": "module"`), TypeScript 6, line endings LF (`.gitattributes`: `* text=auto eol=lf`).
- Licenza EUPL-1.2. Repo pubblico: mai segreti, mai dati personali reali nei fixture.
- Ogni controller porta `@Surface('public'|'private'|'admin')`; admin/private anche `@Scope(...)`. Senza → exit 1.
- Routing case-sensitive e strict su tutti i listener.
- Errori: status code significativo, body JSON `{ "errore": string }` informativo, `Cache-Control: no-store`.
- Crittografia: AES-256-GCM + HKDF-SHA-384 + AAD; HMAC-SHA-384; nessun fallback su decifratura fallita.
- IP salvati solo troncati (IPv4 /24, IPv6 /48); user-agent troncato a 200 caratteri; retention 90 giorni.
- Settings operativi in DB (tabella `app_settings`), bootstrap solo in `.env` (elenco §5.4.9 spec).
- **Test per tutto, eseguiti dalla CI**: nessun codice senza test. Backend: unit + integrazione (Vitest, Postgres/Redis reali in CI); frontend: Vitest + Testing Library; script: `node --test`; e2e: Playwright sullo stack di produzione (Task 17). `tests.yml` esegue unit, integrazione ed e2e su ogni PR (Task 18); `release.yml` riesegue gli e2e sulle immagini firmate prima di pubblicare i tag. Il confronto dal vivo col legacy (Task 10) è l'unico controllo manuale, perché chiama la produzione.
- Commit su branch `feat/fase-1`, merge su `main` via PR alla fine. Messaggi commit Conventional Commits in inglese, con trailer `Co-Authored-By` come da istruzioni di sessione.

## Review Focus

1. **Forma del JSON MIUR che cambia** (radice `@graph`, `data` o array nudo; campi mancanti o non stringa): l'import deve fallire con errore leggibile o scartare la riga, mai attivare una versione vuota → test in Task 9.
2. **Preflight `OPTIONS` del browser senza `X-Api-Key`** da origine ammessa: deve rispondere 204 con header CORS, altrimenti i form non caricano nulla → test in Task 11.
3. **form.io che aggiunge `limit=100&skip=0&sort=...`**: parametri ignoti ignorati, `limit` rispettato → test in Task 10.
4. **Redis giù durante una richiesta pubblica**: `/public/scuole` risponde comunque con l'ultima configurazione in memoria → test in Task 11.
5. **Chiave privata (`vpa1s.`) o formato spazzatura in `X-Api-Key` sul pubblico**: trattata come chiave ignota (401 in enforce, registrata in observe), mai 500 → test in Task 11.

---

### Task 1: Scaffold monorepo, dev stack, test runner

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `pnpm.yaml`, `.npmrc`, `tsconfig.base.json`, `.gitignore`, `.gitattributes`, `.dockerignore`, `.env.example`
- Create: `LICENSE` (testo integrale EUPL-1.2, identico a quello di ComunicaPA), `README.md` iniziale (cos'è VarcoPA, stato "in sviluppo – fase 1", avvio dev, link alla spec; completato in Task 17)
- Create: `apps/backend/{package.json,tsconfig.json,tsconfig.build.json,tsconfig.spec.json,nest-cli.json,vitest.config.ts,vitest.setup.ts,eslint.config.mjs,Dockerfile.dev}`
- Create: `docker-compose.yml` (solo postgres+redis per ora), `docker-compose.override.yml`
- Create: `apps/backend/src/health.spec.ts`

**Interfaces:**
- Produces: comando test `docker compose run --rm backend pnpm test -- <path>`; env di test `TEST_DATABASE_URL`.

Copia e riduci da ComunicaPA: `package.json` root (nome `varcopa`, stesso `packageManager` ed `engines.node: ">=26"`), `pnpm.yaml` (solo `allowBuilds`, niente overrides/ignoreGhsas), `.npmrc`, `.gitattributes`, `vitest.config.ts` del backend identico (swc, forks, maxForks 2). Dipendenze backend: sottoinsieme di ComunicaPA (`@nestjs/{common,core,platform-express,config,typeorm,bullmq}`, `typeorm`, `pg`, `bullmq`, `ioredis`, `ldapjs`, `reflect-metadata`, `rxjs`, `class-validator`, `class-transformer`) + dev (`vitest`, `unplugin-swc`, `@swc/core`, `supertest`, `@nestjs/testing`, `typescript`, `eslint`, `typescript-eslint`, `fast-check`). Postgres e redis con stesse immagini pinnate di ComunicaPA.

- [ ] **Step 1: Write the failing test** `apps/backend/src/health.spec.ts`

```ts
import { describe, it, expect } from 'vitest';
import { DataSource } from 'typeorm';

describe('dev stack', () => {
  it('raggiunge il Postgres di test', async () => {
    const ds = await new DataSource({ type: 'postgres', url: process.env.TEST_DATABASE_URL }).initialize();
    const [{ v }] = await ds.query('select 1 as v');
    expect(v).toBe(1);
    await ds.destroy();
  });
});
```

- [ ] **Step 2: Run** `docker compose build backend && docker compose run --rm backend pnpm test -- src/health.spec.ts` — Expected: PASS (prima di scrivere compose/config: FAIL per servizio mancante).
- [ ] **Step 3: CI minima da subito**: `.github/workflows/tests.yml` iniziale su `pull_request` con job `lint+typecheck`, `unit` e `integration` (servizi Postgres e Redis pinnati come nel compose), action pinnate per SHA come in ComunicaPA, `permissions: contents: read`. Ogni task successivo aggiunge i propri test a questi job; Task 17 aggiunge il job `e2e`, Task 18 completa il resto.
- [ ] **Step 4: Commit** `chore: scaffold monorepo, dev stack and CI tests; add EUPL-1.2 license and README`
- [ ] **Step 5: Push e PR in bozza** `git push -u origin feat/fase-1 && gh pr create --draft --base main --title "Fase 1: scuole"` — Expected: job `tests` verde sulla PR. Da qui ogni push di ogni task fa girare la CI.

---

### Task 2: Bootstrap config da env

**Files:**
- Create: `apps/backend/src/config/bootstrap-config.ts`
- Test: `apps/backend/src/config/bootstrap-config.spec.ts`

**Interfaces:**
- Produces:
```ts
export type Role = 'public' | 'private' | 'admin';
export interface BootstrapConfig {
  nodeEnv: 'development' | 'test' | 'production';
  ports: { public: number; private: number | null; admin: number }; // private null = stessa porta di public
  encryption: { keys: Map<string, Buffer>; activeKid: string };       // APP_ENCRYPTION_KEYS, APP_ENCRYPTION_ACTIVE_KID
  sessionKey: Buffer;                                                 // ADMIN_SESSION_KEY, >= 48 byte
  adminOrigin: string;                                                // ADMIN_ORIGIN, es. https://varcopa-admin.intranet
  trustedProxyCidrs: string[]; privateAllowedCidrs: string[]; egressInternalAllow: string[];
  databaseUrl: string; redisUrl: string;
  ldap: { url: string; mock: boolean; bindDn: string; bindPassword: string; baseDn: string;
          groupRoles: Record<string, 'admin' | 'viewer'>; caFile: string | null };
}
export class BootstrapConfigError extends Error {}
export function loadBootstrapConfig(env: NodeJS.ProcessEnv): BootstrapConfig;
```

Formati: `APP_ENCRYPTION_KEYS=kid1:<base64 32 byte>,kid2:...`; `LDAP_GROUP_ROLES=CN=VarcoPA-Admin,...=admin;CN=...=viewer`; CIDR liste separate da virgola; `LDAP_HOST=mock` → `ldap.mock = true`.

- [ ] **Step 1: Write the failing tests**

```ts
it('rifiuta chiavi di cifratura non da 32 byte', () => expect(() => load({ APP_ENCRYPTION_KEYS: 'k1:' + b64(16) })).toThrow(BootstrapConfigError));
it('rifiuta activeKid assente dal keyring', () => expect(() => load({ APP_ENCRYPTION_ACTIVE_KID: 'k9' })).toThrow(/k9/));
it('rifiuta ADMIN_SESSION_KEY sotto 48 byte', () => expect(() => load({ ADMIN_SESSION_KEY: b64(32) })).toThrow(BootstrapConfigError));
it('in production rifiuta LDAP mock', () => expect(() => load({ NODE_ENV: 'production', LDAP_HOST: 'mock' })).toThrow(/mock/));
it('in production rifiuta ldap:// in chiaro', () => expect(() => load({ NODE_ENV: 'production', LDAP_HOST: 'ldap://dc:389' })).toThrow(/ldaps/));
it('PRIVATE_PORT vuota → ports.private null', () => expect(load({ PRIVATE_PORT: '' }).ports.private).toBeNull());
it('PRIVATE_PORT uguale a PUBLIC_PORT → errore', () => expect(() => load({ PRIVATE_PORT: '8080', PUBLIC_PORT: '8080' })).toThrow());
it('ADMIN_PORT uguale a PUBLIC_PORT → errore', () => expect(() => load({ ADMIN_PORT: '8080' })).toThrow());
it('CIDR non valido → errore', () => expect(() => load({ TRUSTED_PROXY_CIDRS: '10.0.0.0/33' })).toThrow());
```
(`load(over)` = `loadBootstrapConfig({ ...validEnv, ...over })`, `validEnv` definito nello spec file.)

- [ ] **Step 2: Run** `docker compose run --rm backend pnpm test -- src/config` — Expected: FAIL (modulo mancante).
- [ ] **Step 3: Implement** `loadBootstrapConfig` (parsing CIDR con `node:net` `BlockList`/validazione manuale, nessuna libreria nuova).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(config): validate bootstrap environment`

---

### Task 3: Crittografia (keyring, SecretBox, HMAC)

**Files:**
- Create: `apps/backend/src/crypto/secret-box.ts`, `apps/backend/src/crypto/hmac.ts`
- Test: `apps/backend/src/crypto/secret-box.spec.ts`, `apps/backend/src/crypto/hmac.spec.ts`

**Interfaces:**
- Consumes: `BootstrapConfig.encryption`, `BootstrapConfig.sessionKey`.
- Produces:
```ts
export interface SecretContext { table: string; recordId: string; field: string }
export class SecretBox {
  constructor(keys: Map<string, Buffer>, activeKid: string);
  encrypt(plaintext: string, ctx: SecretContext): string;   // "v1:<kid>:<nonce b64url>:<ct+tag b64url>"
  decrypt(value: string, ctx: SecretContext): string;       // lancia DecryptError, mai fallback
  needsRotation(value: string): boolean;                    // kid != activeKid
}
export class DecryptError extends Error {}
export function hmacSha384(key: Buffer, data: string): Buffer;
export function timingSafeEqualStr(a: string, b: string): boolean;
```
Chiave per scopo: `HKDF-SHA-384(master, salt="varcopa", info="secret-box:v1")`, 32 byte. AAD = `v1|<kid>|<table>|<recordId>|<field>`. Nonce 12 byte random.

- [ ] **Step 1: Write the failing tests**

```ts
it('round trip', () => expect(box.decrypt(box.encrypt('s3cret', ctx), ctx)).toBe('s3cret'));
it('formato v1:kid:nonce:ct', () => expect(box.encrypt('x', ctx)).toMatch(/^v1:k1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]+$/));
it('ciphertext spostato su altra riga non decifra', () => expect(() => box.decrypt(box.encrypt('x', ctx), { ...ctx, recordId: 'other' })).toThrow(DecryptError));
it('kid sconosciuto → DecryptError', () => expect(() => box.decrypt('v1:zz:AAAA:BBBB', ctx)).toThrow(DecryptError));
it('tag manomesso → DecryptError', () => { const v = box.encrypt('x', ctx); expect(() => box.decrypt(v.slice(0, -2) + 'AA', ctx)).toThrow(DecryptError); });
it('decifra valori scritti con chiave precedente e segnala rotazione', () => { const old = new SecretBox(keys, 'k0').encrypt('x', ctx); expect(box.decrypt(old, ctx)).toBe('x'); expect(box.needsRotation(old)).toBe(true); });
it('hmacSha384 produce 48 byte', () => expect(hmacSha384(key, 'a')).toHaveLength(48));
```

- [ ] **Step 2: Run** `docker compose run --rm backend pnpm test -- src/crypto` — Expected: FAIL.
- [ ] **Step 3: Implement** con `node:crypto` (`hkdfSync('sha384', ...)`, `createCipheriv('aes-256-gcm', ...)`, `setAAD`).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(crypto): add AES-256-GCM secret box with keyring and AAD`

---

### Task 4: Database, migrazioni, settings cifrati

**Files:**
- Create: `apps/backend/src/database/{data-source.ts,schema.list.ts,database.module.ts,test-db.ts}`
- Create: `apps/backend/src/database/migrations/1800000000000-InitialSchema.ts`
- Create: `apps/backend/src/settings/{app-setting.entity.ts,app-settings.service.ts}`
- Test: `apps/backend/src/database/migrations.integration.spec.ts`, `apps/backend/src/settings/app-settings.service.spec.ts`

**Interfaces:**
- Produces: tabelle (una migrazione iniziale, `synchronize: false` sempre):
  - `app_settings(key text pk, value jsonb, encrypted bool, updated_at, updated_by)`
  - `dataset_sources(dataset text pk, url text, cron text, enabled bool, min_ratio numeric default 0.9)`
  - `dataset_versions(id uuid pk, dataset text, status text check in ('staging','pending_confirmation','active','superseded','failed'), row_count int, source_url text, error text, created_at, activated_at)`
  - `dataset_active(dataset text pk, version_id uuid fk)`
  - `import_runs(id uuid pk, dataset, trigger text check in ('cron','manual'), status text check in ('running','succeeded','pending_confirmation','failed'), started_at, finished_at, rows int, error text, version_id uuid null)`
  - `scuole(version_id uuid, codice_scuola text, nome_scuola, codice_istituto_riferimento, denominazione_istituto, grado_istruzione, comune, provincia, regione, indirizzo, email, sede_direttivo, pk(version_id, codice_scuola))` + indice `(version_id, nome_scuola)`
  - `public_keys(id text pk, name text, secret_enc text, origins text[], allow_server bool, status text check in ('active','revoked'), created_by, created_at, revoked_at, last_used_at)`
  - `access_observations(id bigserial, surface text check in ('public','private','admin'), kind text check in ('no_key','unknown_key','origin_not_allowed','bad_path','method_not_allowed','not_found','rate_limited','login_failed','legacy'), status int, key_id text null, origin text, referer text, path text, ip_trunc text, user_agent text, day date, count bigint, first_seen, last_seen, unique(surface, kind, status, coalesce(key_id,''), origin, referer, path, ip_trunc, user_agent, day))` — `path` senza query string, max 200 caratteri
  - `admin_audit(id bigserial, at, actor text, action text, target text, before jsonb, after jsonb)`
  - `admin_sessions(id_hash bytea pk, username, role, created_at, expires_at, revoked_at)`
```ts
export function createTempDatabase(adminUrl: string, prefix: string): Promise<{ url: string; drop(): Promise<void> }>; // da ComunicaPA
export class AppSettingsService {
  get<T>(key: SettingKey): Promise<T>;                       // default da SETTING_DEFAULTS se assente
  set<T>(key: SettingKey, value: T, actor: string): Promise<void>;
  getSecret(key: SettingKey): Promise<string | null>;        // decifra via SecretBox, ctx {table:'app_settings', recordId:key, field:'value'}
  setSecret(key: SettingKey, value: string, actor: string): Promise<void>;
}
export const SETTING_DEFAULTS = {
  'public.accessMode': 'observe', 'alerts.staleDays': 3, 'datasets.keepVersions': 3,
} as const;
export type SettingKey = keyof typeof SETTING_DEFAULTS;
```

- [ ] **Step 1: Write the failing tests**

```ts
it('applica tutte le migrazioni su DB vuoto e le tabelle esistono', async () => {
  const { url, drop } = await createTempDatabase(process.env.TEST_DATABASE_URL!, 'mig');
  const ds = await new DataSource({ type: 'postgres', url, migrations: MIGRATIONS }).initialize();
  await ds.runMigrations();
  const t = await ds.query(`select table_name from information_schema.tables where table_schema='public'`);
  expect(t.map((r: any) => r.table_name)).toEqual(expect.arrayContaining(['scuole', 'public_keys', 'access_observations', 'admin_audit']));
  await ds.destroy(); await drop();
});
it('get restituisce il default', async () => expect(await settings.get('public.accessMode')).toBe('observe'));
it('setSecret non salva il valore in chiaro', async () => {
  await settings.setSecret('public.accessMode' as any, 'topsecret', 'test');
  const [row] = await ds.query(`select value::text from app_settings`);
  expect(row.value).not.toContain('topsecret');
});
it('valore cifrato illeggibile → errore, non default', async () => {
  await ds.query(`update app_settings set value = '"v1:k1:AAAA:BBBB"'`);
  await expect(settings.getSecret('public.accessMode' as any)).rejects.toThrow();
});
```

- [ ] **Step 2: Run** `docker compose run --rm backend pnpm test -- src/database src/settings` — Expected: FAIL.
- [ ] **Step 3: Implement** entità, migrazione scritta a mano, `AppSettingsService`.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(db): initial schema and encrypted settings`

---

### Task 5: Superfici, listener e default deny

**Files:**
- Create: `apps/backend/src/http/surface.decorator.ts`, `apps/backend/src/http/create-surface-app.ts`, `apps/backend/src/main.ts`
- Test: `apps/backend/src/http/create-surface-app.spec.ts`

**Interfaces:**
- Consumes: `BootstrapConfig`.
- Produces:
```ts
export function Surface(role: Role): ClassDecorator;
export function Scope(scope: string): ClassDecorator & MethodDecorator;
export const LEGACY_ROUTE: unique symbol;               // metadata per /scuole.php
export function LegacyRoute(): ClassDecorator;
export class SurfaceDeclarationError extends Error {}
export function assertSurfaceDeclarations(controllers: Function[], role: Role): void;
export function createSurfaceApp(role: Role | 'public+private', modules: Type[], cfg: BootstrapConfig): Promise<INestApplication>;
// main.ts: ROLE=api (default) avvia public (o public+private se ports.private null) + admin; ROLE=worker avvia il worker (Task 9)
```
`createSurfaceApp`: `NestFactory.create(rootModuleFor(role))`, Express `set('case sensitive routing', true)`, `set('strict routing', true)`, `disable('x-powered-by')`, `set('trust proxy', false)`; dopo `init()` raccoglie i controller registrati (`DiscoveryService`) ed esegue `assertSurfaceDeclarations`. Regole: controller senza `@Surface` → errore; `@Surface` di altro ruolo → errore; `private`/`admin` senza `@Scope` → errore; path controller su `public` deve iniziare con `public/` salvo `@LegacyRoute()`.

- [ ] **Step 1: Write the failing tests**

```ts
it('controller senza @Surface → SurfaceDeclarationError', () => expect(() => assertSurfaceDeclarations([Bare], 'public')).toThrow(SurfaceDeclarationError));
it('controller admin montato su public → errore', () => expect(() => assertSurfaceDeclarations([AdminCtl], 'public')).toThrow());
it('controller admin senza @Scope → errore', () => expect(() => assertSurfaceDeclarations([AdminNoScope], 'admin')).toThrow());
it('controller public fuori da /public senza @LegacyRoute → errore', () => expect(() => assertSurfaceDeclarations([PublicAtRoot], 'public')).toThrow());
it('routing case-sensitive: /PUBLIC/ping → 404', async () => request(publicApp.getHttpServer()).get('/PUBLIC/ping').expect(404));
it('routing strict: /public/ping/ → 404', async () => request(publicApp.getHttpServer()).get('/public/ping/').expect(404));
it('route admin non esiste sul listener public', async () => request(publicApp.getHttpServer()).get('/api/admin/ping').expect(404));
```

- [ ] **Step 2: Run** `docker compose run --rm backend pnpm test -- src/http/create-surface-app` — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(http): per-surface Nest apps with startup default-deny check`

---

### Task 6: Request-target, metodi, IP client, errori, header

**Files:**
- Create: `apps/backend/src/http/request-target.ts`, `apps/backend/src/http/client-ip.ts`, `apps/backend/src/http/error.filter.ts`, `apps/backend/src/http/hardening.ts`
- Test: `apps/backend/src/http/request-target.spec.ts`, `apps/backend/src/http/client-ip.spec.ts`, `apps/backend/src/http/hardening.spec.ts`

**Interfaces:**
- Produces:
```ts
export function isCanonicalRequestTarget(raw: string): boolean;
export function resolveClientIp(peer: string, xff: string | undefined, trustedCidrs: string[]): string;
export function truncateIp(ip: string): string;          // IPv4 → a.b.c.0/24, IPv6 → /48
export type RejectHook = (req: Request, status: number, kind: 'bad_path' | 'method_not_allowed' | 'not_found') => void;
export function applyHardening(app: INestApplication, role: Role | 'public+private', cfg: BootstrapConfig, onReject?: RejectHook): void; // onReject chiamato su 400 path, 405, 404 finale
// middleware in ordine: request-target (400) → metodi (public: GET/HEAD/OPTIONS, altrimenti 405) → body limit 64kb → header sicurezza → client ip in req.clientIp
export class JsonErrorFilter implements ExceptionFilter {} // body { errore }, Cache-Control no-store, nessuno stack
```
`isCanonicalRequestTarget` lavora su `req.originalUrl` grezzo (path, prima di `?`): rifiuta `%2e`/`%2E`, `%2f`/`%2F`, `%5c`/`%5C`, `\`, `//`, `;`, `%00`, `%25` (doppia codifica), segmenti `.` o `..`, absolute-form (`http:`), path non iniziante con `/`. `resolveClientIp`: se `peer` non in `trustedCidrs` → `peer`; altrimenti scorre XFF da destra e ritorna il primo IP non fidato (se tutti fidati → il più a sinistra). Header: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Content-Security-Policy: default-src 'none'` sulle API.

- [ ] **Step 1: Write the failing tests**

```ts
it.each(['/public/scuole', '/scuole.php', '/api/scuole.php'])('accetta %s', p => expect(isCanonicalRequestTarget(p)).toBe(true));
it.each(['/public/..%2fprivate/x', '/public/%2e%2e/admin', '/public//scuole', '/public/scuole;x', '/public\\scuole',
         '/public/%252e%252e/x', '/public/./scuole', '/public/../private', 'http://evil/public', '/public/%00'])
  ('rifiuta %s', p => expect(isCanonicalRequestTarget(p)).toBe(false));
it('peer non fidato: XFF ignorato', () => expect(resolveClientIp('203.0.113.9', '1.2.3.4', ['10.0.0.0/8'])).toBe('203.0.113.9'));
it('peer fidato: primo non fidato da destra', () => expect(resolveClientIp('10.0.0.2', '6.6.6.6, 198.51.100.7, 10.0.0.5', ['10.0.0.0/8'])).toBe('198.51.100.7'));
it('tronca IPv4 a /24', () => expect(truncateIp('198.51.100.7')).toBe('198.51.100.0/24'));
it('tronca IPv6 a /48', () => expect(truncateIp('2001:db8:abcd:12::1')).toBe('2001:db8:abcd::/48'));
it('POST su public → 405', () => request(app).post('/public/ping').expect(405));
it('path non canonico → 400 JSON no-store', () => request(app).get('/public/%2e%2e/x').expect(400).expect('cache-control', 'no-store'));
it('errore non espone stack', async () => { const r = await request(app).get('/public/boom'); expect(JSON.stringify(r.body)).not.toMatch(/at .*\.ts/); });
```

- [ ] **Step 2: Run** `docker compose run --rm backend pnpm test -- src/http` — Expected: FAIL.
- [ ] **Step 3: Implement**; `applyHardening` chiamato da `createSurfaceApp` prima di `init()`.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(http): reject non-canonical paths, resolve client ip, harden responses`

---

### Task 7: Fetch in uscita sicuro (egress)

**Files:**
- Create: `apps/backend/src/datasets/egress/safe-fetch.ts`
- Test: `apps/backend/src/datasets/egress/safe-fetch.spec.ts`

**Interfaces:**
- Produces:
```ts
export interface SafeFetchOptions { timeoutMs: number; maxBytes: number; internalAllow: string[] }
export class EgressError extends Error { constructor(public readonly reason: 'scheme'|'resolved_private'|'redirect'|'too_large'|'timeout'|'http_status'|'network', message: string) }
export function validateSourceUrl(url: string): void;                 // sincrona: solo https, niente credenziali in URL, niente IP letterali privati
export function safeFetch(url: string, opts: SafeFetchOptions): Promise<Buffer>;
```
`safeFetch`: risolve DNS (`dns.promises.lookup(host, { all: true })`), rifiuta se un indirizzo è loopback/privato/link-local/CGNAT/`169.254.169.254`/ULA salvo match in `internalAllow`; si connette all'IP risolto (agent `https` con `lookup` fissato) mantenendo SNI e `Host`; `redirect: manual` → 3xx = `EgressError('redirect')`; abort oltre `maxBytes` o `timeoutMs`; status non 2xx = `http_status`. Il messaggio d'errore non include il body remoto. Default per MIUR: `timeoutMs: 60000`, `maxBytes: 200 * 1024 * 1024`.

- [ ] **Step 1: Write the failing tests** (server HTTPS locale con certificato self-signed di test e `lookup` iniettabile)

```ts
it('rifiuta http://', () => expect(() => validateSourceUrl('http://dati.istruzione.it/x.json')).toThrow(EgressError));
it('rifiuta host che risolve a 10.x', async () => expect(safeFetch('https://intranet.test/x', optsResolving('10.1.2.3'))).rejects.toMatchObject({ reason: 'resolved_private' }));
it('rifiuta 169.254.169.254', async () => expect(safeFetch('https://meta.test/', optsResolving('169.254.169.254'))).rejects.toMatchObject({ reason: 'resolved_private' }));
it('ammette IP interno se in internalAllow', async () => expect(safeFetch(localUrl, { ...opts, internalAllow: ['127.0.0.1/32'] })).resolves.toBeInstanceOf(Buffer));
it('non segue redirect', async () => expect(safeFetch(redirectUrl, allowLocal)).rejects.toMatchObject({ reason: 'redirect' }));
it('interrompe oltre maxBytes', async () => expect(safeFetch(bigUrl, { ...allowLocal, maxBytes: 1024 })).rejects.toMatchObject({ reason: 'too_large' }));
it('errore http non include il body remoto', async () => { const e = await safeFetch(err500Url, allowLocal).catch(x => x); expect(e.message).not.toContain('SECRET-BODY'); });
```

- [ ] **Step 2: Run** `docker compose run --rm backend pnpm test -- src/datasets/egress` — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(egress): https-only fetch with pinned DNS and private-range rejection`

---

### Task 8: Normalizzatore MIUR e fixture

**Files:**
- Create: `apps/backend/src/datasets/scuole/miur-normalizer.ts`
- Create: `apps/backend/test/fixtures/miur-scuole.sample.json` (25 record reali tagliati dal JSON MIUR pubblico; include: almeno 2 sedi direttivo, 2 gradi diversi, un record con `\` nel nome, un record senza `CODICESCUOLA`, un campo non stringa)
- Test: `apps/backend/src/datasets/scuole/miur-normalizer.spec.ts`

**Interfaces:**
- Produces:
```ts
export interface ScuolaRow { codice_scuola: string; nome_scuola: string; codice_istituto_riferimento: string;
  denominazione_istituto: string; grado_istruzione: string; comune: string; provincia: string; regione: string;
  indirizzo: string; email: string; sede_direttivo: string }
export class MiurFormatError extends Error {}
export function extractMiurRecords(json: unknown): unknown[];          // @graph | data | array, altrimenti MiurFormatError
export function normalizeMiurScuola(raw: unknown): ScuolaRow | null;   // null se manca codice o nome
```
Semantica da `scuole.php` `pulisciTesto`: valore non scalare → `''`; `trim`; rimozione di `\`. `comune`, `provincia`, `regione`, `sede_direttivo`, `codice_istituto_riferimento` in maiuscolo. `grado_istruzione` conservato come nel sorgente (la risposta legacy lo restituisce non maiuscolo). Mapping campi `miur:*` come nel legacy più `miur:REGIONE`.

- [ ] **Step 1: Write the failing tests**

```ts
it('estrae da @graph, data e array', () => { for (const j of [{ '@graph': [1] }, { data: [1] }, [1]]) expect(extractMiurRecords(j)).toEqual([1]); });
it('forma sconosciuta → MiurFormatError', () => expect(() => extractMiurRecords({ foo: 1 })).toThrow(MiurFormatError));
it('record senza codice → null', () => expect(normalizeMiurScuola({ 'miur:DENOMINAZIONESCUOLA': 'X' })).toBeNull());
it('rimuove backslash e spazi', () => expect(normalizeMiurScuola(rec({ 'miur:DENOMINAZIONESCUOLA': ' A\\B ' }))!.nome_scuola).toBe('AB'));
it('valore non scalare → stringa vuota', () => expect(normalizeMiurScuola(rec({ 'miur:INDIRIZZOEMAILSCUOLA': { x: 1 } }))!.email).toBe(''));
it('comune in maiuscolo, grado conservato', () => { const r = normalizeMiurScuola(rec({ 'miur:DESCRIZIONECOMUNE': 'Montesilvano', 'miur:DESCRIZIONETIPOLOGIAGRADOISTRUZIONESCUOLA': 'Scuola Primaria' }))!; expect(r.comune).toBe('MONTESILVANO'); expect(r.grado_istruzione).toBe('Scuola Primaria'); });
it('fixture: 24 righe valide su 25', () => expect(extractMiurRecords(fixture).map(normalizeMiurScuola).filter(Boolean)).toHaveLength(24));
```

- [ ] **Step 2: Run** `docker compose run --rm backend pnpm test -- src/datasets/scuole/miur-normalizer` — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(scuole): MIUR record extraction and normalization`

---

### Task 9: Import versionato, worker e pianificazione

**Files:**
- Create: `apps/backend/src/datasets/dataset-versions.service.ts`, `apps/backend/src/datasets/scuole/scuole-import.service.ts`
- Create: `apps/backend/src/worker/{worker.module.ts,import.processor.ts,import.scheduler.ts}`; `main.ts` gestisce `ROLE=worker`
- Test: `apps/backend/src/datasets/scuole/scuole-import.integration.spec.ts`, `apps/backend/src/worker/import.scheduler.spec.ts`

**Interfaces:**
- Consumes: `safeFetch`, `validateSourceUrl` (Task 7), `extractMiurRecords`/`normalizeMiurScuola` (Task 8), `AppSettingsService` (Task 4).
- Produces:
```ts
export type ImportOutcome = { status: 'succeeded' | 'pending_confirmation' | 'failed'; runId: string; versionId: string | null; rows: number; error?: string; errorKind?: 'download' | 'format' | 'empty' | 'locked' };
export class DatasetVersionsService {
  activeVersionId(dataset: string): Promise<string | null>;
  activate(dataset: string, versionId: string): Promise<void>;        // transazione: dataset_active + status active/superseded
  confirm(dataset: string, versionId: string, actor: string): Promise<void>; // pending_confirmation → active
  rollback(dataset: string, actor: string): Promise<string>;           // riattiva la superseded più recente
  prune(dataset: string, keep: number): Promise<number>;               // cancella versioni non attive oltre keep (righe incluse)
}
export class ScuoleImportService {
  run(trigger: 'cron' | 'manual', fetcher?: (url: string) => Promise<Buffer>): Promise<ImportOutcome>;
}
export function isRetryable(o: ImportOutcome): boolean;              // true solo per errori di download (EgressError reason network|timeout|http_status)
export const IMPORT_QUEUE = 'dataset-import';                          // job data: { dataset: 'scuole', trigger }
```
Algoritmo `run`: `pg_try_advisory_lock(hashtext('import:scuole'))` (se non ottenuto → outcome failed `error: 'import già in corso'`, nessuna nuova riga in `import_runs` running duplicata); fetch dall'URL di `dataset_sources`; `extractMiurRecords` + normalize, deduplica per `codice_scuola` (ultimo vince); 0 righe valide → failed; insert batch (1000) in `scuole` con nuovo `version_id` status `staging`; confronto con `row_count` della versione attiva: `rows < active * min_ratio` → `pending_confirmation`; altrimenti `activate`; `prune(keep = datasets.keepVersions)`; esito in `import_runs`. Su qualunque errore: versione `failed`, righe staging cancellate, versione attiva intatta. Scheduler: legge `dataset_sources.cron` all'avvio del worker e a ogni modifica (evento Redis `settings:changed`), registra job ripetibile BullMQ `upsertJobScheduler('scuole', { pattern: cron, tz: 'Europe/Rome' })`; default cron `0 3 * * *` (aggiornamento ogni 24 ore). Download fallito (rete, timeout, HTTP non 2xx): la versione attiva resta servita invariata e il job viene ritentato con `attempts: 4, backoff: { type: 'exponential', delay: 15 * 60_000 }` (15, 30, 60 min); dopo l'ultimo tentativo l'esito resta `failed` e la dashboard mostra l'alert `import_failed` (e `stale` oltre 3 giorni). Errori di formato/soglia non vengono ritentati.

- [ ] **Step 1: Write the failing tests** (DB temporaneo, `fetcher` iniettato che serve il fixture)

```ts
it('primo import attiva la versione', async () => { const o = await svc.run('manual', serve(fixture)); expect(o.status).toBe('succeeded'); expect(await versions.activeVersionId('scuole')).toBe(o.versionId); });
it('calo sotto il 90% → pending_confirmation, attiva invariata', async () => { const a = await svc.run('manual', serve(fixture)); const b = await svc.run('manual', serve(firstN(fixture, 5))); expect(b.status).toBe('pending_confirmation'); expect(await versions.activeVersionId('scuole')).toBe(a.versionId); });
it('confirm attiva la versione in attesa', async () => { /* ...b pending */ await versions.confirm('scuole', b.versionId!, 'tester'); expect(await versions.activeVersionId('scuole')).toBe(b.versionId); });
it('JSON malformato → failed, attiva invariata, nessuna riga staging', async () => { const a = await svc.run('manual', serve(fixture)); const b = await svc.run('manual', serve(Buffer.from('{'))); expect(b.status).toBe('failed'); expect(await versions.activeVersionId('scuole')).toBe(a.versionId); expect(await countRows(b.versionId)).toBe(0); });
it('zero righe valide → failed', async () => expect((await svc.run('manual', serve({ '@graph': [{}] }))).status).toBe('failed'));
it('due run concorrenti: uno solo importa', async () => { const [x, y] = await Promise.all([svc.run('manual', slow(fixture)), svc.run('manual', serve(fixture))]); expect([x.status, y.status].filter(s => s === 'failed')).toHaveLength(1); });
it('rollback riattiva la precedente', async () => { const a = await svc.run('manual', serve(fixture)); await svc.run('manual', serve(fixture)); expect(await versions.rollback('scuole', 't')).toBe(a.versionId); });
it('prune mantiene keep versioni', async () => { for (let i = 0; i < 5; i++) await svc.run('manual', serve(fixture)); expect(await countVersions()).toBe(3); });
it('download fallito: versione attiva servita invariata, errore ritentabile', async () => { const a = await svc.run('manual', serve(fixture)); const b = await svc.run('cron', () => Promise.reject(new EgressError('network', 'down'))); expect(b.status).toBe('failed'); expect(await versions.activeVersionId('scuole')).toBe(a.versionId); expect(isRetryable(b)).toBe(true); });
it('errore di formato non ritentabile', async () => expect(isRetryable(await svc.run('cron', serve(Buffer.from('{'))))).toBe(false));
it('scheduler registra il cron della sorgente', async () => { await scheduler.sync(); expect(queue.upsertJobScheduler).toHaveBeenCalledWith('scuole', { pattern: '0 3 * * *', tz: 'Europe/Rome' }, expect.anything()); });
```

- [ ] **Step 2: Run** `docker compose run --rm backend pnpm test -- src/datasets src/worker` — Expected: FAIL.
- [ ] **Step 3: Implement**; aggiungi servizio `worker` (stessa immagine, `ROLE=worker`) a compose e override.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(scuole): versioned import with threshold, lock, rollback and scheduler`

---

### Task 10: Query e endpoint `/public/scuole`

**Files:**
- Create: `apps/backend/src/datasets/scuole/scuole.query.ts`, `apps/backend/src/datasets/scuole/scuole.public.controller.ts`
- Test: `apps/backend/src/datasets/scuole/scuole.query.integration.spec.ts`, `apps/backend/src/datasets/scuole/scuole.public.controller.spec.ts`, `apps/backend/src/datasets/scuole/contract.spec.ts`

**Interfaces:**
- Consumes: `DatasetVersionsService.activeVersionId`, `ScuolaRow`.
- Produces:
```ts
export interface ScuoleFilter { q?: string; provincia?: string; regione?: string; citta?: string; direttivo?: string; istituto?: string; grado?: string; limit?: string }
export interface ScuolaResponse { label: string; value: string; codice_scuola: string; nome_scuola: string; codice_istituto_riferimento: string;
  denominazione_istituto: string; grado_istruzione: string; comune: string; provincia: string; indirizzo: string; email: string; sede_direttivo: string }
export interface NormalizedFilter { q: string; provincia: string; regione: string; citta: string; direttivo: boolean; istituto: string; gradi: string[]; limit: number }
export function parseScuoleFilter(query: Record<string, unknown>): NormalizedFilter; // ignora chiavi ignote e valori non stringa, non lancia mai
export class ScuoleQueryService { search(f: NormalizedFilter): Promise<ScuolaResponse[] | null> } // null = nessuna versione attiva
export function sendScuole(res: Response, rows: ScuolaResponse[] | null): void;
```
Semantica (spec §5.3): `q` ILIKE su nome o codice; `provincia`/`regione`/`citta` → `upper(trim(x))` e `position(x in col) > 0`; `direttivo=SI` → `sede_direttivo='SI'`; `istituto` uguaglianza su maiuscolo; `grado` split `,`, OR di `position(upper(trim(g)) in upper(grado_istruzione)) > 0`; `limit` intero, default 200, min 1, max 1000, non numerico → 200; `ORDER BY nome_scuola COLLATE "C", codice_scuola` poi `LIMIT`. Parametri SQL sempre bindati. `label = nome + ' (' + codice + ')'`, `value = codice`. Controller: nessun `ValidationPipe` con `forbidNonWhitelisted`. `sendScuole`: `null` → 503 `{errore:'Dati non disponibili'}` + `no-store`; altrimenti 200, `Cache-Control: private, max-age=3600`, `Vary: Origin, X-Api-Key`.

Compatibilità, due livelli:
- **CI**: `contract.spec.ts` verifica il contratto della spec §5.3 sul fixture (campi, `label`/`value`, semantica di ogni filtro), risultati attesi scritti a mano.
- **Confronto dal vivo** (manuale, prima del cutover): `scripts/compare/compare-legacy.mjs <legacyUrl> <varcopaUrl> <apiKey>` chiama con GET sia l'endpoint originale (`https://servizi.comune.montesilvano.pe.it/api/scuole.php`) sia `/public/scuole` di VarcoPA con le stesse query e confronta i JSON. Query: `provincia=PE`, `citta=MONTESILVANO`, `provincia=PE&grado=infanzia,primaria`, `provincia=PE&direttivo=SI`, `istituto=<un codice istituto di Montesilvano>`, `q=<parte di un nome>`, `regione=ABRUZZO&grado=secondaria`; tutte con `limit=1000` e filtri abbastanza stretti da restare sotto il limite (così la differenza voluta "ordina poi tronca" non interviene). Confronto: array ordinati per `codice_scuola`, uguaglianza campo per campo; output = elenco differenze per query, exit 1 se ce ne sono. Prerequisito: VarcoPA ha importato lo stesso URL MIUR usato dall'originale. Solo GET di dati pubblici, pausa di 1 s tra le chiamate.

- [ ] **Step 1: Write the failing tests**

```ts
it('nessuna versione attiva → 503 no-store', () => request(app).get('/public/scuole').expect(503).expect('cache-control', 'no-store'));
it('parametri ignoti ignorati (form.io)', () => request(app).get('/public/scuole?limit=100&skip=0&sort=x&select=y').expect(200));
it('limit rispettato e massimo 1000', async () => { expect((await get('?limit=3')).body).toHaveLength(3); expect(parseScuoleFilter({ limit: '5000' }).limit).toBe(1000); });
it('limit non numerico → 200', () => expect(parseScuoleFilter({ limit: 'abc' }).limit).toBe(200));
it('grado multiplo in OR', async () => { const r = (await get('?grado=infanzia,primaria&limit=1000')).body; expect(r.every((s: any) => /INFANZIA|PRIMARIA/i.test(s.grado_istruzione))).toBe(true); });
it('ordina per nome poi applica limit', async () => { const all = (await get('?limit=1000')).body; expect((await get('?limit=2')).body).toEqual(all.slice(0, 2)); });
it('q con caratteri SQL non rompe', () => request(app).get("/public/scuole?q=%27%3B%20drop").expect(200));
it('header cache e Vary', () => request(app).get('/public/scuole').expect('cache-control', 'private, max-age=3600').expect('vary', /Origin.*X-Api-Key/));
it('ogni elemento ha esattamente i campi del contratto', async () => expect(Object.keys((await get('?limit=1')).body[0])).toEqual(['label','value','codice_scuola','nome_scuola','codice_istituto_riferimento','denominazione_istituto','grado_istruzione','comune','provincia','indirizzo','email','sede_direttivo']));
it('label = "nome (codice)", value = codice', async () => { const s = (await get('?limit=1')).body[0]; expect(s.label).toBe(`${s.nome_scuola} (${s.codice_scuola})`); expect(s.value).toBe(s.codice_scuola); });
it('citta per sottostringa case-insensitive', async () => expect((await get('?citta=silvan&limit=1000')).body.map((s: any) => s.codice_scuola)).toEqual(FIXTURE_EXPECTED.cittaSilvan));
it('direttivo=SI solo sedi direttivo', async () => expect((await get('?direttivo=si&limit=1000')).body.every((s: any) => s.sede_direttivo === 'SI')).toBe(true));
it('istituto per uguaglianza', async () => expect((await get(`?istituto=${FIXTURE_EXPECTED.istituto.toLowerCase()}&limit=1000`)).body.map((s: any) => s.codice_scuola)).toEqual(FIXTURE_EXPECTED.istitutoCodici));
```

- [ ] **Step 2: Run** `docker compose run --rm backend pnpm test -- src/datasets/scuole` — Expected: FAIL.
- [ ] **Step 2b: Write** `scripts/compare/compare-legacy.mjs` (Node puro, `fetch` nativo, nessuna dipendenza) e il suo test `scripts/compare/compare-legacy.test.mjs` sulla sola funzione di diff: `diffResults(a, b)` → `[]` per array uguali in ordine diverso; segnala codice mancante, codice in più, campo diverso.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS. Poi, con stack dev avviato e import fatto dall'URL MIUR reale: `node scripts/compare/compare-legacy.mjs https://servizi.comune.montesilvano.pe.it/api/scuole.php http://localhost:8080/public/scuole <chiave dev>` — Expected: nessuna differenza, exit 0.
- [ ] **Step 5: Commit** `feat(scuole): public search endpoint compatible with legacy contract`

---

### Task 11: Chiavi pubbliche, origini, CORS, osservazioni, rate limit

**Files:**
- Create: `apps/backend/src/access/{public-key.format.ts,public-keys.service.ts,access-policy.ts,public-access.middleware.ts,observations.service.ts,rate-limit.service.ts,config-cache.ts}`
- Test: `apps/backend/src/access/public-key.format.spec.ts`, `apps/backend/src/access/access-policy.spec.ts`, `apps/backend/src/access/public-access.middleware.spec.ts`, `apps/backend/src/access/observations.service.integration.spec.ts`

**Interfaces:**
- Consumes: `SecretBox`, `AppSettingsService`, `truncateIp`, `req.clientIp`.
- Produces:
```ts
export interface ParsedKey { kind: 'public' | 'private'; id: string; secret: string }
export function parseApiKey(raw: string | undefined): ParsedKey | null;    // "vpa1p.<base32 16>.<b64url 43>" | "vpa1s...."; altro → null
export function generatePublicKey(): { id: string; secret: string; token: string };
export interface PublicKeyRecord { id: string; name: string; origins: string[]; allowServer: boolean; status: 'active' | 'revoked' }
export class PublicKeysService {
  create(input: { name: string; origins: string[]; allowServer: boolean }, actor: string): Promise<{ record: PublicKeyRecord; token: string }>;
  reveal(id: string): Promise<string>;                 // decifra secret_enc, ricompone token
  update(id: string, patch: Partial<Pick<PublicKeyRecord, 'name' | 'origins' | 'allowServer'>>, actor: string): Promise<PublicKeyRecord>;
  revoke(id: string, actor: string): Promise<void>;
  list(): Promise<PublicKeyRecord[]>;
}
export type AccessDecision =
  | { allow: true; corsOrigin: string | null; observe?: ObservationKind; keyId: string | null }
  | { allow: false; status: 401 | 403; corsOrigin: string | null; observe: ObservationKind; keyId: string | null };
export type ObservationKind = 'no_key' | 'unknown_key' | 'origin_not_allowed' | 'bad_path' | 'method_not_allowed' | 'not_found' | 'rate_limited' | 'login_failed' | 'legacy';
export function decidePublicAccess(input: { mode: 'observe' | 'enforce'; key: ParsedKey | null; record: PublicKeyRecord | null; secretOk: boolean; origin: string | undefined }): AccessDecision;
export function preflightAllowed(origin: string | undefined, allOrigins: Set<string>): boolean;
export class ConfigCache { snapshot(): AccessSnapshot } // chiavi attive + origini + mode; refresh da DB ogni 30 s e su evento Redis 'access:changed'; se refresh fallisce tiene l'ultima copia
export class ObservationsService { record(o: { surface: Role; kind: ObservationKind; status: number; keyId: string | null; origin: string; referer: string; path: string; ip: string; userAgent: string }): void; } // buffer in memoria, flush ogni 10 s con upsert count+1; tetto 5000 righe/giorno, oltre → riga '(altro)'; tronca IP, path (200, senza query), UA (200)
export function recordRejection(req: Request, status: number, kind: ObservationKind, surface: Role): void; // helper usato da request-target, metodi, 404, guard, rate limit
export class RateLimitService { hit(bucket: string, limit: number, windowSec: number): Promise<boolean> } // Redis INCR+EXPIRE; Redis giù → contatore in memoria
```
Registrazione di ogni rifiuto (spec §5.4.2-bis): `recordRejection` viene chiamato dal middleware request-target (400), dal middleware metodi (405), da un handler finale 404 su ogni listener, dal middleware chiavi (401/403, anche in enforce), dal rate limit (429) e dal login admin fallito (Task 13, `surface: 'admin'`, `kind: 'login_failed'`). Il middleware di Task 6 accetta un hook `onReject(req, status, kind)` iniettato qui, così Task 6 non dipende da Task 11. Regole `decidePublicAccess` (spec §5.4.2): chiave privata o non parsabile → `unknown_key`; `Origin` `null` = non ammessa; origine presente e non in `record.origins` → `origin_not_allowed`; origine assente e `!allowServer` → `origin_not_allowed`; in `observe` ogni caso negativo → `allow: true` + `observe`; in `enforce` → 401 (no/unknown key) o 403 (origine). `corsOrigin` = origine solo se in unione origini ammesse. Confronto segreto con `timingSafeEqualStr`. Middleware montato su `/public/*`: `OPTIONS` → 204 con `Access-Control-Allow-Origin` (se ammessa), `Access-Control-Allow-Methods: GET, OPTIONS`, `Access-Control-Allow-Headers: X-Api-Key`, `Access-Control-Max-Age: 600`; rate limit: 120 req/min per chiave, 60 req/min per IP troncato senza chiave → 429 `no-store`; aggiorna `last_used_at` in modo asincrono (max 1/min per chiave).

- [ ] **Step 1: Write the failing tests**

```ts
it('parse chiave pubblica valida', () => expect(parseApiKey(generatePublicKey().token)?.kind).toBe('public'));
it.each(['', 'abc', 'vpa1p.x', 'vpa1p.' + 'A'.repeat(16) + '.' + '!'.repeat(43)])('formato invalido %s → null', s => expect(parseApiKey(s)).toBeNull());
it('enforce: nessuna chiave → 401', () => expect(decide({ mode: 'enforce', key: null })).toMatchObject({ allow: false, status: 401, observe: 'no_key' }));
it('enforce: chiave privata sul pubblico → 401 unknown_key', () => expect(decide({ mode: 'enforce', key: priv })).toMatchObject({ status: 401, observe: 'unknown_key' }));
it('enforce: origine non ammessa → 403', () => expect(decide({ mode: 'enforce', key: k, record: rec, secretOk: true, origin: 'https://evil.example' })).toMatchObject({ status: 403 }));
it('enforce: Origin null → 403', () => expect(decide({ mode: 'enforce', key: k, record: rec, secretOk: true, origin: 'null' })).toMatchObject({ status: 403 }));
it('observe: origine non ammessa → servita e osservata', () => expect(decide({ mode: 'observe', key: k, record: rec, secretOk: true, origin: 'https://evil.example' })).toMatchObject({ allow: true, observe: 'origin_not_allowed' }));
it('preflight senza chiave da origine ammessa → 204 con CORS', () => request(app).options('/public/scuole').set('Origin', SITE).set('Access-Control-Request-Headers', 'x-api-key').expect(204).expect('access-control-allow-origin', SITE).expect('access-control-allow-headers', /X-Api-Key/i));
it('403 porta comunque header CORS', () => request(enforceApp).get('/public/scuole').set('X-Api-Key', token).set('Origin', 'https://evil.example').expect(403).expect('cache-control', 'no-store'));
it('chiave revocata → 401 entro un refresh', async () => { await keys.revoke(id, 't'); await cache.refresh(); await request(enforceApp).get('/public/scuole').set('X-Api-Key', token).set('Origin', SITE).expect(401); });
it('Redis giù: richiesta pubblica servita con ultima config', async () => { await redis.disconnect(); await request(app).get('/public/scuole').set('X-Api-Key', token).set('Origin', SITE).expect(200); });
it('osservazioni: IP troncato e cardinalità limitata', async () => { for (let i = 0; i < 6000; i++) obs.record({ ...o, origin: `https://o${i}.example` }); await obs.flush(); expect(await countRows()).toBeLessThanOrEqual(5001); expect(await anyIpNotTruncated()).toBe(false); });
it('rate limit → 429', async () => { for (let i = 0; i < 120; i++) await hit(); await request(app).get('/public/scuole').set('X-Api-Key', token).set('Origin', SITE).expect(429); });
it.each([
  ['enforce senza chiave', () => request(enforceApp).get('/public/scuole').set('Origin', SITE), 'no_key', 401],
  ['origine non ammessa', () => request(enforceApp).get('/public/scuole').set('X-Api-Key', token).set('Origin', 'https://evil.example'), 'origin_not_allowed', 403],
  ['path non canonico', () => request(app).get('/public/%2e%2e/private'), 'bad_path', 400],
  ['metodo non ammesso', () => request(app).post('/public/scuole'), 'method_not_allowed', 405],
  ['scansione /private sul pubblico', () => request(app).get('/private/qualcosa'), 'not_found', 404],
])('ogni rifiuto è registrato: %s', async (_n, call, kind, status) => { await call(); await obs.flush(); expect(await lastObservation()).toMatchObject({ kind, status, surface: 'public' }); });
it('registra il path senza query string', async () => { await request(app).get('/private/x?token=SEGRETO'); await obs.flush(); const o = await lastObservation(); expect(o.path).toBe('/private/x'); expect(JSON.stringify(o)).not.toContain('SEGRETO'); });
```

- [ ] **Step 2: Run** `docker compose run --rm backend pnpm test -- src/access` — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(access): public keys with per-key origins, observe/enforce modes and rate limit`

---

### Task 12: Sensore legacy `/scuole.php`

**Files:**
- Create: `apps/backend/src/datasets/scuole/scuole.legacy.controller.ts`
- Test: `apps/backend/src/datasets/scuole/scuole.legacy.controller.spec.ts`

**Interfaces:**
- Consumes: `ObservationsService.record` (`surface: 'public'`, `kind: 'legacy'`, `status: 410`), `RateLimitService`.
- Produces: `@Surface('public') @LegacyRoute()` controller con route `GET /scuole.php` e `GET /api/scuole.php` (+ `HEAD`), `OPTIONS` 204 con `Access-Control-Allow-Origin: *`. **Non restituisce dati e non interroga il DB.** Risposta sempre `410` `{ errore: 'Endpoint dismesso: usare /public/scuole con X-Api-Key' }`, `Cache-Control: no-store`, `Access-Control-Allow-Origin: *`, `Deprecation: true`, `Link: </public/scuole>; rel="successor-version"`. Nessun middleware chiavi (escluso esplicitamente dal mount di Task 11), rate limit per IP 60/min (oltre: 429, registrato come `rate_limited`). Ogni richiesta → observation `legacy` con `origin` (header `Origin`, `''` se assente), `referer`, `path`, IP troncato, UA. Nessun setting/interruttore.

- [ ] **Step 1: Write the failing tests**

```ts
it('risponde 410 senza dati, no-store, CORS *', async () => { const r = await request(app).get('/scuole.php?limit=5').set('Origin', 'https://altro.example').expect(410); expect(r.headers['cache-control']).toBe('no-store'); expect(r.headers['access-control-allow-origin']).toBe('*'); expect(r.body).toEqual({ errore: 'Endpoint dismesso: usare /public/scuole con X-Api-Key' }); });
it('anche /api/scuole.php', () => request(app).get('/api/scuole.php').expect(410));
it('header Deprecation e Link', () => request(app).get('/scuole.php').expect('deprecation', 'true').expect('link', '</public/scuole>; rel="successor-version"'));
it('non interroga il DB', async () => { const spy = vi.spyOn(queryService, 'search'); await request(app).get('/scuole.php'); expect(spy).not.toHaveBeenCalled(); });
it('registra origine CORS, referer e IP troncato', async () => { await request(app).get('/scuole.php').set('Origin', 'https://altro.example').set('Referer', 'https://altro.example/form'); await obs.flush(); expect(await lastObservation()).toMatchObject({ kind: 'legacy', status: 410, origin: 'https://altro.example', referer: 'https://altro.example/form', ip_trunc: expect.stringMatching(/\/(24|48)$/) }); });
it('chiamata server senza Origin registrata con origine vuota', async () => { await request(app).get('/scuole.php'); await obs.flush(); expect(await lastObservation()).toMatchObject({ kind: 'legacy', origin: '' }); });
it('/SCUOLE.PHP → 404', () => request(app).get('/SCUOLE.PHP').expect(404));
```

- [ ] **Step 2: Run** `docker compose run --rm backend pnpm test -- src/datasets/scuole/scuole.legacy` — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(scuole): legacy /scuole.php sensor returning 410 and recording callers`

---

### Task 13: Autenticazione admin (LDAP, sessioni, audit)

**Files:**
- Create: `apps/backend/src/admin/auth/{ldap.service.ts,admin-sessions.service.ts,admin-auth.guard.ts,auth-mode-lock.ts,admin-auth.controller.ts}`, `apps/backend/src/admin/audit/admin-audit.service.ts`
- Test: `apps/backend/src/admin/auth/*.spec.ts`, `apps/backend/src/admin/audit/admin-audit.service.spec.ts`

**Interfaces:**
- Consumes: `BootstrapConfig.ldap`, `sessionKey`, `hmacSha384`, `RateLimitService`.
- Produces:
```ts
export type AdminRole = 'admin' | 'viewer';
export interface AdminPrincipal { username: string; role: AdminRole }
export class LdapService { authenticate(username: string, password: string): Promise<AdminPrincipal | null> } // filtri come oggetti ldapjs (EqualityFilter), mai stringhe; ruolo da memberOf ∩ groupRoles; nessun gruppo → null
export class AdminSessionsService {
  create(p: AdminPrincipal): Promise<string>;      // token random 32 byte; in DB solo hmacSha384(sessionKey, token); scadenza 8h, inattività 30 min
  resolve(token: string): Promise<AdminPrincipal | null>;
  revoke(token: string): Promise<void>;
}
export class AdminAuthGuard implements CanActivate {} // cookie 'vpa_admin' + @Scope('admin:read'|'admin:write'): viewer solo :read; mutazioni richiedono header Origin uguale a ADMIN_ORIGIN
export class AdminAuditService { log(e: { actor: string; action: string; target: string; before?: unknown; after?: unknown }): Promise<void> } // rimuove ricorsivamente campi 'secret','token','password'
export function assertAuthModeAllowed(cfg: BootstrapConfig, settings: AppSettingsService): Promise<void>; // pattern system.authRealSeen di ComunicaPA
```
Endpoint su listener admin: `POST /api/admin/auth/login` (rate limit 5 tentativi/15 min per username e per IP; cookie `vpa_admin` `HttpOnly; Secure; SameSite=Strict; Path=/api/admin`), `POST /api/admin/auth/logout`, `GET /api/admin/auth/me`. Login/logout/fallimenti in audit. Mock (`LDAP_HOST=mock`, solo non-production): `admin/admin` → admin, `viewer/viewer` → viewer. Origin admin da `BootstrapConfig.adminOrigin`. In production `ldaps://` con `tlsOptions: { ca: readFile(caFile), rejectUnauthorized: true }`.

- [ ] **Step 1: Write the failing tests**

```ts
it('login mock ok → cookie HttpOnly Secure SameSite=Strict', async () => { const r = await login('admin', 'admin').expect(200); expect(r.headers['set-cookie'][0]).toMatch(/HttpOnly.*Secure.*SameSite=Strict/i); });
it('sessione salvata solo come HMAC', async () => { const t = await sessions.create(p); expect(JSON.stringify(await ds.query('select * from admin_sessions'))).not.toContain(t); });
it('viewer non può mutare', () => agentAs('viewer').post('/api/admin/sources/scuole').set('Origin', ADMIN_ORIGIN).send({}).expect(403));
it('mutazione senza Origin admin → 403', () => agentAs('admin').put('/api/admin/sources/scuole').send({}).expect(403));
it('sesto tentativo fallito → 429', async () => { for (let i = 0; i < 5; i++) await login('admin', 'x'); await login('admin', 'x').expect(429); });
it('dopo authRealSeen il mock è rifiutato', async () => { await settings.set('system.authRealSeen' as any, true, 'sys'); await expect(assertAuthModeAllowed(mockCfg, settings)).rejects.toThrow(); });
it('audit non salva segreti', async () => { await audit.log({ actor: 'a', action: 'x', target: 't', after: { token: 'vpa1p.X', name: 'n' } }); expect(JSON.stringify(await ds.query('select after from admin_audit'))).not.toContain('vpa1p.X'); });
it('filtro LDAP con caratteri speciali non altera la query', async () => expect(await ldap.authenticate('a*)(uid=*', 'x')).toBeNull());
it('login fallito registrato come rifiuto admin', async () => { await login('admin', 'x'); await obs.flush(); expect(await lastObservation()).toMatchObject({ surface: 'admin', kind: 'login_failed', status: 401 }); });
```

- [ ] **Step 2: Run** `docker compose run --rm backend pnpm test -- src/admin` — Expected: FAIL.
- [ ] **Step 3: Implement** (riferimento: ComunicaPA `auth/ldap/ldap.service.ts`, `auth/auth-mode-lock.ts`; non copiare `LDAP_TLS_SKIP_VERIFY`).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(admin): LDAP login, server-side sessions, audit`

---

### Task 14: API admin

**Files:**
- Create: `apps/backend/src/admin/{sources.controller.ts,imports.controller.ts,public-keys.controller.ts,access.controller.ts,legacy.controller.ts,audit.controller.ts,dashboard.controller.ts}`
- Test: `apps/backend/src/admin/admin-api.integration.spec.ts`

**Interfaces:**
- Consumes: servizi Task 4, 9, 11, 12, 13.
- Produces (tutte sotto `/api/admin`, `@Surface('admin')`, scope `admin:read` per GET e `admin:write` per il resto; ogni mutazione → `AdminAuditService.log`; ogni mutazione su chiavi/settings pubblica evento Redis `access:changed` o `settings:changed`):
  - `GET /sources`, `PUT /sources/:dataset` `{url, cron, enabled, minRatio}` (valida con `validateSourceUrl` e cron valido)
  - `POST /imports/:dataset/run` (accoda job), `GET /imports/:dataset?limit=50`, `POST /imports/:dataset/versions/:id/confirm`, `POST /imports/:dataset/rollback`
  - `GET /public-keys`, `POST /public-keys` → `{record, token}`, `GET /public-keys/:id/reveal` → `{token}` (audit `reveal`), `PATCH /public-keys/:id`, `POST /public-keys/:id/revoke`
  - `GET /access/mode`, `PUT /access/mode` `{mode:'observe'|'enforce'}`
  - `GET /access/observations?surface=&kind=&status=&days=7`, aggregati per `(surface, kind, status, key_id, origin, referer, path, ip_trunc)` con somma `count`, `first_seen`, `last_seen` (vista "Accessi non autorizzati")
  - `GET /legacy` (osservazioni kind `legacy`), `POST /legacy/enroll` `{origin, keyId?: string, name?: string}` → aggiunge l'origine a una chiave esistente o crea una nuova chiave (risposta come `POST /public-keys`)
  - `GET /audit?limit=100&before=`
  - `GET /dashboard` → `{ datasets: [{ dataset, activeVersionId, rows, activatedAt, lastRun: {status, finishedAt, error} , alerts: ('import_failed'|'stale'|'pending_confirmation'|'no_active_version')[] }], legacyCallers7d: number, unknownAccess7d: number, accessMode }` (`stale` = `activatedAt` più vecchio di `alerts.staleDays`)
  - Retention: job giornaliero nel worker cancella `access_observations` e `admin_audit` oltre 90 giorni, `admin_sessions` scadute.

- [ ] **Step 1: Write the failing tests**

```ts
it('PUT source con http:// → 400', () => admin.put('/api/admin/sources/scuole').send({ url: 'http://x', cron: '0 3 * * *', enabled: true, minRatio: 0.9 }).expect(400));
it('PUT source valida → audit con before/after', async () => { await admin.put('/api/admin/sources/scuole').send(valid).expect(200); expect(await lastAudit()).toMatchObject({ action: 'sources.update', target: 'scuole' }); });
it('creare chiave restituisce token una volta e reveal lo ridà', async () => { const { body } = await admin.post('/api/admin/public-keys').send({ name: 'sito', origins: [SITE], allowServer: false }).expect(201); expect((await admin.get(`/api/admin/public-keys/${body.record.id}/reveal`)).body.token).toBe(body.token); });
it('list non contiene token né secret_enc', async () => expect(JSON.stringify((await admin.get('/api/admin/public-keys')).body)).not.toMatch(/vpa1p\.|secret/));
it('enroll da osservazione legacy aggiunge origine', async () => { await admin.post('/api/admin/legacy/enroll').send({ origin: 'https://altro.example', keyId: id }).expect(200); expect((await keys.list()).find(k => k.id === id)!.origins).toContain('https://altro.example'); });
it('origine non valida rifiutata', () => admin.post('/api/admin/public-keys').send({ name: 'x', origins: ['javascript:alert(1)'], allowServer: false }).expect(400));
it('dashboard segnala no_active_version prima del primo import', async () => expect((await admin.get('/api/admin/dashboard')).body.datasets[0].alerts).toContain('no_active_version'));
it('dashboard segnala stale', async () => { await ageActiveVersion(4); expect((await admin.get('/api/admin/dashboard')).body.datasets[0].alerts).toContain('stale'); });
it('retention cancella osservazioni oltre 90 giorni', async () => { await insertObservation({ day: daysAgo(91) }); await retention.run(); expect(await countObservations()).toBe(0); });
```

- [ ] **Step 2: Run** `docker compose run --rm backend pnpm test -- src/admin/admin-api` — Expected: FAIL.
- [ ] **Step 3: Implement** (DTO con `class-validator`; origini valide = URL `https://` o `http://localhost:<porta>` solo in dev, senza path).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(admin): sources, imports, public keys, access mode, legacy and audit APIs`

---

### Task 15: Frontend admin

**Files:**
- Create: `apps/frontend-admin/` (Vite + React 19, struttura e config da ComunicaPA ridotte: `package.json`, `vite.config.ts`, `vitest.config.ts`, `tsconfig*.json`, `index.html`, `src/{main.tsx,App.tsx,api.ts}`, `src/pages/{Login,Dashboard,Sources,Imports,PublicKeys,Access,Legacy,Audit}.tsx`, `nginx/default.conf`, `Dockerfile`, `Dockerfile.dev`)
- Test: `apps/frontend-admin/src/pages/*.test.tsx`

**Interfaces:**
- Consumes: API Task 14 (tipi in `packages/shared-types` se servono a entrambi; altrimenti in `src/api.ts`).
- Produces: SPA servita da nginx unprivileged (porta 8080 nel container); `nginx/default.conf` inoltra **solo** `location /api/admin/` → `http://backend:${ADMIN_PORT}`; ogni altro `/api/` → 404. Nessun token in `localStorage`: solo cookie. Header CSP restrittiva sulla SPA.

Pagine: **Dashboard** (card per dataset con alert, numero client legacy 7 gg, accessi non autorizzati 7 gg, modalità accesso); **Fonti** (URL, cron, abilitata, soglia); **Import** (storico, "Importa ora", conferma versione in attesa, rollback); **Chiavi pubbliche** (crea → mostra token con copia + istruzioni form.io header `X-Api-Key`; origini; revoca; "mostra chiave"); **Accessi non autorizzati** (modalità osserva/obbligatoria con conferma, tabella di tutti i rifiuti filtrabile per superficie/tipo/status, con path, origine, IP troncato, contatore); **Client legacy** (tabella origine/referer/IP/UA/contatore/ultimo visto, azione "Censisci"); **Audit**. Ruolo `viewer`: azioni nascoste e disabilitate.

- [ ] **Step 1: Write the failing tests**

```tsx
it('Dashboard mostra alert no_active_version', async () => { mockApi('/api/admin/dashboard', dash({ alerts: ['no_active_version'] })); render(<Dashboard />); expect(await screen.findByText(/nessun dato attivo/i)).toBeInTheDocument(); });
it('creazione chiave mostra il token una volta', async () => { /* submit form */ expect(await screen.findByText(/vpa1p\./)).toBeInTheDocument(); });
it('Censisci da Client legacy chiama enroll con l\'origine', async () => { /* click */ expect(fetchMock).toHaveBeenCalledWith('/api/admin/legacy/enroll', expect.objectContaining({ body: expect.stringContaining('https://altro.example') })); });
it('viewer non vede "Importa ora"', async () => { asViewer(); render(<Imports />); expect(screen.queryByRole('button', { name: /importa ora/i })).toBeNull(); });
it('passaggio a obbligatoria chiede conferma', async () => { /* click */ expect(await screen.findByRole('dialog')).toBeInTheDocument(); });
```

- [ ] **Step 2: Run** `docker compose run --rm frontend-admin pnpm test` — Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** — Expected: PASS. Poi `docker compose up -d` e verifica manuale: login mock, crea chiave, importa ora, dashboard verde.
- [ ] **Step 5: Commit** `feat(frontend-admin): admin console for phase 1`

---

### Task 16: Immagini e compose di produzione

**Files:**
- Create: `apps/backend/Dockerfile` (da ComunicaPA: corepack verificato, `pnpm deploy --prod`, `apk upgrade`, npm/corepack rimossi, `USER node`, `CMD ["node","dist/main.js"]`)
- Create: `apps/backend/src/http/health.controller.ts` (`@Surface('public')`, `GET /public/healthz` → 204, esente da chiave e rate limit)
- Modify: `docker-compose.yml` (prod), `docker-compose.override.yml`, `.env.example`, `package.json` root (devDependency `yaml`)
- Test: `scripts/ci/test/compose-prod.test.mjs`

**Interfaces:**
- Produces: immagini `ghcr.io/comune-di-montesilvano/varcopa-backend` (usata da `backend` e `worker` con `ROLE`) e `varcopa-frontend-admin`.

`docker-compose.yml` prod: solo volumi named; `backend` pubblica **solo** `${PUBLISH_ADDR:-127.0.0.1}:${PUBLIC_PORT_HOST:-20001}:8080` (porta del vecchio container, così il proxy non cambia destinazione); listener admin **non pubblicato**; `frontend-admin` pubblica `${ADMIN_PUBLISH_ADDR:-127.0.0.1}:${ADMIN_PORT_HOST:-20002}:8080`; postgres/redis non pubblicati; tutti `read_only: true`, `security_opt: [no-new-privileges:true]`, `cap_drop: [ALL]`, tmpfs con `mode=` (podman), healthcheck (`GET /public/healthz` interno, non nel prefisso dati — route `@Surface('public')` che risponde `204`); `restart: unless-stopped`. Override dev: build da `Dockerfile.dev`, bind mount, porte DB esposte, `LDAP_HOST=mock`.

- [ ] **Step 1: Write the failing test** (`node --test`, parse YAML con `yaml` già in devDeps di root)

```js
test('prod compose: nessun bind mount', () => assert.ok(allVolumes(prod).every(v => !v.startsWith('.') && !v.startsWith('/'))));
test('prod compose: postgres, redis e worker senza ports', () => ['postgres', 'redis', 'worker'].forEach(s => assert.equal(prod.services[s].ports, undefined)));
test('prod compose: backend pubblica una sola porta, legata a PUBLISH_ADDR', () => assert.deepEqual(prod.services.backend.ports, ['${PUBLISH_ADDR:-127.0.0.1}:${PUBLIC_PORT_HOST:-20001}:8080']));
test('prod compose: tmpfs senza uid=/gid=', () => assert.ok(allTmpfs(prod).every(t => !/uid=|gid=/.test(t))));
test('prod compose: no-new-privileges ovunque', () => Object.values(prod.services).forEach(s => assert.ok(s.security_opt?.includes('no-new-privileges:true'))));
```

- [ ] **Step 2: Run** `docker compose run --rm backend node --test /app/scripts/ci/test/` — Expected: FAIL.
- [ ] **Step 3: Implement**; `docker compose -f docker-compose.yml config` deve validare.
- [ ] **Step 4: Run** — Expected: PASS; `docker build -f apps/backend/Dockerfile .` riuscito.
- [ ] **Step 5: Commit** `build: production images and compose`

---

### Task 17: Suite e2e (Playwright)

**Files:**
- Create: `e2e/{package.json,playwright.config.ts,tsconfig.json,global-setup.ts,run.sh,docker-compose.e2e.yml,README.md,.gitignore}` (struttura da ComunicaPA `e2e/`, stessa versione di `@playwright/test` e immagine Playwright pinnata per digest)
- Create: `e2e/fixtures/miur-mock/` (nginx HTTPS con certificato di una CA di test generata da `run.sh`, serve `miur-full.json` e `miur-ridotto.json` derivati dal fixture del Task 8)
- Create: `e2e/fixtures/ldap/` (server LDAP di test in container pinnato per digest, **ldaps** con la stessa CA di test; utenti `e2e-admin` nel gruppo admin, `e2e-viewer` nel gruppo viewer)
- Create: `e2e/tests/{public-scuole,legacy-sensor,rejections,admin-import,admin-keys,surface-isolation}.spec.ts`
- Modify: `pnpm-workspace.yaml` (aggiunge `e2e`, senza script `test`: gira solo con `run.sh`)

**Interfaces:**
- Consumes: immagini Task 16; API e UI Task 10–15.
- Produces: `bash e2e/run.sh` → exit 0 se tutta la suite passa; artefatti in `e2e/playwright-report`, `e2e/test-results`.

Stack e2e = `docker-compose.yml` di produzione + `e2e/docker-compose.e2e.yml` (progetto compose `varcopa-e2e`, mai quello dev), `NODE_ENV=production`, **LDAP reale di test in `ldaps://`** (nessun mock: in produzione il mock è rifiutato e così si esercita il vero codice LDAP), `NODE_EXTRA_CA_CERTS` con la CA di test, `EGRESS_INTERNAL_ALLOW` limitato alla sola rete del mock MIUR, segreti random generati da `run.sh`. Playwright gira in container sulla rete dello stack e raggiunge: listener pubblico (`backend:8080`), frontend admin (`frontend-admin:8080`), mock MIUR.

- [ ] **Step 1: Write the failing tests**

```ts
// admin-import.spec.ts
test('login LDAP, configura fonte, importa, dashboard attiva', async ({ page }) => {
  await loginAs(page, 'e2e-admin');
  await page.getByRole('link', { name: 'Fonti' }).click();
  await page.getByLabel('URL').fill(MIUR_MOCK + '/miur-full.json');
  await page.getByRole('button', { name: 'Salva' }).click();
  await page.getByRole('link', { name: 'Import' }).click();
  await page.getByRole('button', { name: 'Importa ora' }).click();
  await expect(page.getByText('succeeded')).toBeVisible({ timeout: 60_000 });
  await page.getByRole('link', { name: 'Dashboard' }).click();
  await expect(page.getByText(/nessun dato attivo/i)).toHaveCount(0);
});
test('file ridotto → in attesa di conferma → conferma → rollback', async ({ page }) => { /* fonte su miur-ridotto.json, importa, vede "in attesa", conferma, poi rollback; API pubblica riflette ogni passaggio */ });
test('viewer non vede azioni di modifica', async ({ page }) => { await loginAs(page, 'e2e-viewer'); await page.goto('/import'); await expect(page.getByRole('button', { name: 'Importa ora' })).toHaveCount(0); });

// admin-keys.spec.ts
test('crea chiave, il token funziona sull’API pubblica dall’origine ammessa', async ({ page, request }) => { /* crea chiave con origine SITE, legge token, GET /public/scuole con X-Api-Key e Origin SITE → 200 */ });
test('revoca chiave → 401 in modalità obbligatoria', async ({ page, request }) => { /* passa a obbligatoria con conferma, revoca, GET → 401 */ });

// public-scuole.spec.ts
test('form.io: preflight + GET da browser su pagina dell’origine ammessa', async ({ page }) => { /* page servita da origine SITE (route intercettata) fa fetch con header X-Api-Key → riceve array, nessun errore CORS in console */ });
test('origine non ammessa da browser → bloccata in obbligatoria', async ({ page }) => { /* fetch da origine diversa → errore, status 403 */ });
test('parametri form.io ignoti accettati', async ({ request }) => { expect((await request.get('/public/scuole?limit=100&skip=0&sort=x', { headers: auth })).status()).toBe(200); });

// legacy-sensor.spec.ts
test('/scuole.php registra la chiamata e compare in "Client legacy" con l’origine CORS', async ({ page, request }) => { /* GET /scuole.php con Origin https://altro.example → vista legacy mostra l’origine con contatore ≥ 1 */ });
test('censisci aggiunge l’origine a una chiave', async ({ page }) => { /* click Censisci → origine nella chiave */ });
test('/scuole.php risponde 410 senza dati', async ({ request }) => { const r = await request.get('/scuole.php?provincia=PE'); expect(r.status()).toBe(410); expect(await r.json()).toEqual({ errore: 'Endpoint dismesso: usare /public/scuole con X-Api-Key' }); });

// rejections.spec.ts
test('ogni rifiuto compare in "Accessi non autorizzati"', async ({ page, request }) => {
  await request.get('/private/qualcosa');          // 404
  await request.get('/public/%2e%2e/admin');       // 400
  await request.post('/public/scuole');            // 405
  await request.get('/public/scuole', { headers: { Origin: SITE } }); // 401 in obbligatoria
  await loginAs(page, 'e2e-admin'); await page.goto('/accessi');
  for (const k of ['not_found', 'bad_path', 'method_not_allowed', 'no_key']) await expect(page.getByRole('row', { name: new RegExp(k) })).toBeVisible();
});

// surface-isolation.spec.ts
test('API admin non raggiungibili dal listener pubblico', async ({ request }) => { for (const p of ['/api/admin/auth/me', '/api/admin/public-keys', '/API/ADMIN/auth/me']) expect([400, 404]).toContain((await request.get(PUBLIC + p)).status()); });
test('frontend admin non inoltra /api/ diversi da /api/admin/', async ({ request }) => { expect((await request.get(ADMIN_UI + '/api/public/scuole')).status()).toBe(404); });
```

- [ ] **Step 2: Run** `bash e2e/run.sh` — Expected: FAIL finché fixture e stack e2e non sono pronti, poi PASS.
- [ ] **Step 3: Aggiungi job `e2e` a `tests.yml`** (build locale immagini + `bash e2e/run.sh`, upload artefatti se fallisce).
- [ ] **Step 4: Commit e push** `test(e2e): Playwright suite on production-like stack, run in CI` — Expected: job `e2e` verde sulla PR.

---

### Task 18: CI/CD, publiccode, documentazione

**Files:**
- Modify: `.github/workflows/tests.yml` (da Task 1/17)
- Create: `.github/workflows/{release.yml,security.yml,security-alerts.yml,security-autofix.yml,scorecard.yml,publiccode-validate.yml,ghcr-cleanup.yml,dependabot-automerge.yml,trivy-version-check.yml,toolchain-version-check.yml}`, `.github/dependabot.yml`, `.trivyignore.yaml`, `scripts/` necessari (da ComunicaPA `main`)
- Create: `publiccode.yml`, `SECURITY.md`, `CONTRIBUTING.md`, `CLAUDE.md`, `docs/cutover-scuole.md`
- Modify: `README.md` (completo: scopo, architettura a superfici, endpoint `/public/scuole` con esempio di configurazione form.io e header `X-Api-Key`, sensore `/scuole.php`, avvio dev, deploy, sicurezza, licenza EUPL-1.2), `LICENSE` invariata

**Interfaces:**
- Consumes: immagini Task 16.

Adattamenti: nomi immagini `varcopa-*`; `tests.yml` su `pull_request` **e** `merge_group` (rimuovere le condizioni `github.event_name != 'pull_request'` su build e test) con job: `lint+typecheck`, `unit` (backend, frontend, `node --test scripts/`), `integration` (servizi Postgres e Redis, migrazioni da zero), `e2e` (build locale delle immagini + `bash e2e/run.sh`, artefatti Playwright caricati se fallisce); check richiesto `tests` = job aggregatore che fallisce se uno qualsiasi fallisce. `release.yml`: job e2e sulle immagini firmate prima di `publish`, come in ComunicaPA. Rimuovere riferimenti a frontend-citizen, pdf-extractor, mailpit. `publiccode.yml` con `name: VarcoPA`, `localisedName: VarcoPA – API Gateway e Hub Dati dell'Ente`, keywords dalla spec, `developmentStatus: beta`, licenza `EUPL-1.2`. `docs/cutover-scuole.md` = runbook spec §5.3 "Cutover", con come primo controllo prima di toccare il proxy l'esecuzione di `compare-legacy.mjs` contro l'istanza di produzione di VarcoPA (exit 0 richiesto), più: verifica sul host reale dell'IP sorgente visto dietro podman rootless (spec §5.4.5) e richiesta a chi gestisce il proxy di instradare `/public`, `/private`, `/scuole.php`, `/api/scuole.php` verso VarcoPA e di valutare `X25519MLKEM768`. `CLAUDE.md` con comandi dev e regole `@Surface`/crittografia.

- [ ] **Step 1: Run** actionlint e validazione `publiccode.yml` con gli stessi strumenti e versioni pinnate usati nei workflow di ComunicaPA (`security.yml`, `publiccode-validate.yml`) — Expected: nessun errore.
- [ ] **Step 2: Commit** `ci: tests, release and security workflows; publiccode and docs`
- [ ] **Step 3: Push e PR pronta** `git push && gh pr ready` — Expected: tutti i job di `tests` (unit, integration, e2e) verdi sulla PR.
- [ ] **Step 4: Prerequisiti org (manuali, da segnalare all'utente)**: GitHub App bot installata sul repo, secret `BOT_CLIENT_ID`/`BOT_PRIVATE_KEY` (anche Dependabot), ruleset su `main` con check `tests` richiesto.
