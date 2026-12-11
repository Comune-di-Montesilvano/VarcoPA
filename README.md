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
docker compose run --rm backend pnpm test -- src/health.spec.ts   # un singolo spec
docker compose run --rm backend pnpm test                          # suite completa
docker compose run --rm backend sh -c "pnpm lint && pnpm typecheck"
```

Postgres e Redis partono automaticamente come dipendenze del servizio `backend`.

## Licenza

Distribuito con licenza [EUPL-1.2](LICENSE).
