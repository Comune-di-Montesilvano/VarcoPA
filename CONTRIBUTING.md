# Contribuire a VarcoPA

Issue e pull request sono benvenute. Le vulnerabilità di sicurezza **non** vanno aperte come issue pubbliche: vedi [SECURITY.md](SECURITY.md).

## Segnalare un bug o proporre una funzionalità

Apri una [issue](https://github.com/Comune-di-Montesilvano/VarcoPA/issues) indicando versione (tag immagine), passi per riprodurre, comportamento atteso e osservato. Mai dati personali reali, chiavi (`vpa1p.…`), segreti del `.env` o log non anonimizzati nelle issue o negli allegati: usare dati fittizi.

## Pull request

Tutte le modifiche a `main` passano da pull request, con merge solo a check verdi: il check richiesto è `tests`, affiancato dai controlli di `security.yml`. Sulla PR girano i controlli veloci (lint, type-check, test degli script, dipendenze); unit, integration, e2e e scansione delle immagini girano nella merge queue, sul commit già unito a `main`: se falliscono, la PR esce dalla coda e non viene unita.

Per i maintainer: il ruleset di `main` con il check `tests` richiesto e l'opzione «Allow auto-merge» vanno attivati **prima** di salvare i secret del bot (`BOT_CLIENT_ID`/`BOT_PRIVATE_KEY`): le PR di Dependabot e dell'autofix usano l'auto-merge, che senza check richiesti unirebbe subito PR non testate.

Prima di aprire una PR:

1. I test passano (comandi in [README.md](README.md#sviluppo): `pnpm test:unit` e `pnpm test:integration` nel container del backend, test del frontend-admin, `node --test scripts/...` per gli script di CI e sicurezza).
2. Lint e controllo dei tipi passano (`pnpm lint && pnpm typecheck` in backend e frontend-admin).
3. Leggi [CLAUDE.md](CLAUDE.md): regole su superfici, path, IP, crittografia e test.

## Test automatici (policy)

**Ogni nuova funzionalità e ogni bugfix includono test automatici** che ne coprono il comportamento: Vitest per backend e frontend-admin, Playwright (`e2e/`) per i flussi end-to-end. Un bugfix aggiunge un test di regressione che fallisce senza la correzione. Gli spec che usano Postgres o Redis si chiamano `*.integration.spec.ts`. Una PR senza test va motivata nella descrizione (es. sola documentazione o configurazione).

## Stile del codice

- TypeScript in strict mode (`tsconfig.base.json`), oxlint senza warning.
- Commenti, documentazione e messaggi utente in italiano; commit in formato [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `ci:`…).
- Nessun segreto o dato personale reale nel codice, nei test, nei log o nei commit.

## Licenza

Contribuendo accetti che il tuo contributo sia distribuito sotto [EUPL-1.2](LICENSE), la licenza del progetto.
