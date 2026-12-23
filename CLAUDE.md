# CLAUDE.md

Istruzioni per chi sviluppa su VarcoPA (persone e agenti). Disegno: `docs/superpowers/specs/2026-12-11-varcopa-design.md`; panoramica e deploy: `README.md`.

## Monorepo

- `apps/backend`: NestJS 12 (ESM, Node 26). Stessa immagine per i listener (`backend`) e per il worker degli import (`ROLE=worker`).
- `apps/frontend-admin`: console React 19 + Vite, servita da nginx che inoltra solo `/api/admin/*` al listener admin.
- `e2e/`: Playwright sullo stack di produzione di prova (`e2e/run.sh`).
- `scripts/`: confronto con il legacy (`compare/`), vincoli del compose (`ci/`), gate e autofix di sicurezza (`security/`), release (`release-notes.sh`, `rebuild-check.sh`, `smoke-stack.sh`, `verify-images.sh`).
- pnpm workspace unico alla radice (`pnpm-lock.yaml`); versione di pnpm solo dal campo `packageManager`.
- TypeScript 7 (`tsc` compila anche il backend, senza Nest CLI) e oxlint: regole comuni in `oxlintrc.base.json`, elencate una per una; quelle React in `apps/frontend-admin/.oxlintrc.json`. Non aggiungere pacchetti che richiedono l'API JavaScript di TypeScript 6 (typescript-eslint, `@nestjs/cli`).

## Comandi

Tutto in Docker, niente Node sull'host (`cp .env.example .env`, poi decommentare `COMPOSE_FILE`).

```bash
docker compose build backend
docker compose run --rm backend pnpm test:unit            # spec unitari, senza servizi
docker compose run --rm backend pnpm test:integration     # *.integration.spec.ts (Postgres/Redis)
docker compose run --rm backend sh -c "pnpm lint && pnpm typecheck"
docker compose run --rm --no-deps frontend-admin pnpm test
docker compose run --rm --no-deps frontend-admin sh -c "pnpm lint && pnpm typecheck"
docker compose up -d                                       # dev: console http://localhost:3000 (admin/admin, LDAP mock)
bash e2e/run.sh                                            # E2E Playwright (anche in CI, job e2e)
# test degli script (in CI nel job lint+typecheck). Niente Node sull'host: in un container, immagine
# Debian (release-notes.sh richiede bash). scripts/ci/test/compose-prod.test.mjs richiede anche
# il pacchetto `yaml` del workspace installato per Linux: in pratica lo esegue la CI.
docker run --rm -v "$PWD:/w" -w /w node:26 node --test scripts/compare scripts/security/test scripts/ci/test/release-notes.test.mjs
```

Validazione dei workflow e di `publiccode.yml` (stesse versioni della CI):

```bash
docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:1.7.12 -oneline
docker run --rm -v "$PWD:/repo" -w /repo --entrypoint publiccode-parser publiccodeyml/libpubliccode:v5.5.1 publiccode.yml
```

(Git Bash su Windows: prefisso `MSYS_NO_PATHCONV=1`.)

## Regole (non negoziabili)

- **Superfici.** Ogni controller ha `@Surface('public'|'private'|'admin')`; i controller `private` e `admin` hanno anche `@Scope(...)` (sul controller o su ogni handler). Senza dichiarazione l'app non parte: non aggirarlo.
- **Path pubblici** sempre sotto `public/`. Unica eccezione: le route legacy `@LegacyRoute()` elencate in `LEGACY_ROUTE_PATHS` (`/scuole.php`, `/api/scuole.php`).
- **`admin:anonymous`** solo su login e logout (`ADMIN_ANONYMOUS_ROUTES`); ogni altra route admin richiede sessione e scope.
- **Mai normalizzare i path**: i path non canonici si rifiutano con `400` (`http/request-target.ts`). Routing case-sensitive e strict. La classe di sicurezza di una richiesta viene dai metadata del controller, mai da confronti sul path.
- **IP del client** solo da `http/client-ip.ts` (`TRUSTED_PROXY_CIDRS`, XFF letto da destra) e salvato solo **troncato** (`truncateIp`: IPv4 /24, IPv6 /48). L'IP non autorizza mai nulla in fase 1.
- **Niente segreti in log, audit, errori o risposte**: né chiavi (`vpa1p.…`), né password, né valori del keyring o della sessione, né body delle risposte remote dei connettori. L'audit admin registra prima/dopo senza segreti.
- **Crittografia** solo tramite `crypto/secret-box.ts` (`SecretBox`: AES-256-GCM, chiave per scopo con HKDF-SHA-384 dal keyring `APP_ENCRYPTION_KEYS`, AAD = versione + kid + tabella + id + campo). Decifratura fallita = errore, mai fallback. HMAC con `crypto/hmac.ts` (SHA-384). Niente primitive scritte a mano altrove.
- **Chiamate in uscita** dei connettori solo HTTPS, con DNS fissato e destinazioni private rifiutate salvo `EGRESS_INTERNAL_ALLOW`; nessun fallback TLS "solo classico".
- **Test.** Ogni funzionalità e bugfix con test. Gli spec che usano Postgres o Redis si chiamano `*.integration.spec.ts` (job CI `integration`); tutti gli altri sono unitari e non toccano servizi esterni.
- **Compose.** Produzione solo con `-f docker-compose.yml` (mai l'override di sviluppo); vincoli in `scripts/ci/test/compose-prod.test.mjs`. tmpfs con `mode=`, mai `uid=`/`gid=` (Podman rootless). Il listener admin non si pubblica mai.

## CI e rilasci

- `tests.yml`: sulle PR solo `lint+typecheck` (con i test degli script); `unit`, `integration` ed `e2e` solo in merge queue, sul commit già unito a `main`. Il check richiesto è l'aggregatore `tests`.
- `security.yml`: dependency review, `pnpm audit` e Trivy sui sorgenti, differenziali su PR e in merge queue rispetto alla base; Trivy sulle immagini non sulle PR, solo in merge queue, su `main` e ogni giorno.
- `release.yml`: su tag `vX.Y.Z` (creati solo dal maintainer) build, Trivy, firma cosign e attestazioni, smoke ed e2e sulle immagini firmate, poi tag e release GitHub con le note di `docs/releases/<tag>.md`. Rebuild giornaliero di `latest` solo con una causa reale.
- Ogni Action pinnata per SHA completo con commento di versione; `permissions:` minimi per workflow e job; Trivy fissato (`version:`) e aggiornato da `trivy-version-check.yml`.
- Commit in inglese, Conventional Commits. Documentazione e commenti in italiano.
