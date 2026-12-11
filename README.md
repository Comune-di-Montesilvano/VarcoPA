# VarcoPA

Gateway NestJS del Comune di Montesilvano: espone in modo pubblico e controllato i dati aperti (a partire dall'anagrafe delle scuole MIUR) che oggi sono serviti da script legacy.

**Stato: in sviluppo, fase 1 (scuole).** Il progetto non e' ancora utilizzabile in produzione.

Il progetto di riferimento e' descritto in [docs/superpowers/specs/2026-12-11-varcopa-design.md](docs/superpowers/specs/2026-12-11-varcopa-design.md); il piano della fase 1 e' in [docs/superpowers/plans/2026-12-11-fase-1-scuole.md](docs/superpowers/plans/2026-12-11-fase-1-scuole.md).

## Sviluppo

Tutto gira in Docker: non servono Node o pnpm sull'host.

```bash
cp .env.example .env
# decommenta COMPOSE_FILE in .env (separatore ";" su Windows, ":" su Linux/macOS)
docker compose build backend
docker compose run --rm backend pnpm test:unit                          # solo spec unitari (senza DB)
docker compose run --rm backend pnpm test:integration                   # solo *.integration.spec.ts (Postgres/Redis)
docker compose run --rm backend pnpm test -- src/health.integration.spec.ts   # un singolo spec
docker compose run --rm backend sh -c "pnpm lint && pnpm typecheck"
```

Postgres e Redis partono automaticamente come dipendenze del servizio `backend`.

**Console admin** (`apps/frontend-admin`, React + Vite): `docker compose up -d` e poi http://localhost:3000 (in sviluppo LDAP e' simulato, utente `admin`/`admin`). Il dev server inoltra `/api/admin` al listener admin del backend; `ADMIN_ORIGIN` deve restare `http://localhost:3000`.

```bash
docker compose build frontend-admin
docker compose run --rm --no-deps frontend-admin pnpm test
docker compose run --rm --no-deps frontend-admin sh -c "pnpm lint && pnpm typecheck"
```

**Convenzione test.** Gli spec che richiedono Postgres/Redis si chiamano `*.integration.spec.ts` e girano con `test:integration` (nel job CI `integration`, con `TEST_DATABASE_URL` obbligatoria: senza, falliscono subito con un messaggio chiaro). Tutti gli altri `*.spec.ts` sono unitari, non toccano servizi esterni e girano con `test:unit` (job CI `unit`). Un spec DB con nome sbagliato fallirebbe nel job unit: non rinominarlo per farlo passare.

## Licenza

Distribuito con licenza [EUPL-1.2](LICENSE).
