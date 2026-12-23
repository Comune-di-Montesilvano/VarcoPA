# VarcoPA

**VarcoPA – API Gateway e Hub Dati dell'Ente.** Gateway API del Comune di Montesilvano: raccoglie una volta i dati che servono a più applicativi (a partire dall'anagrafe delle scuole MIUR) e li distribuisce al sito, ai moduli form.io e agli applicativi interni, da un solo punto di configurazione e di controllo. Sostituisce il vecchio container che serviva `scuole.php` e ne eredita il nome `api.comune.montesilvano.pe.it`.

**Stato: beta, fase 1 (scuole).** Il disegno completo è in [docs/superpowers/specs/2026-12-11-varcopa-design.md](docs/superpowers/specs/2026-12-11-varcopa-design.md), il piano della fase 1 in [docs/superpowers/plans/2026-12-11-fase-1-scuole.md](docs/superpowers/plans/2026-12-11-fase-1-scuole.md), la messa in esercizio al posto del vecchio container in [docs/cutover-scuole.md](docs/cutover-scuole.md).

## Architettura a superfici

| Superficie | Prefisso | Listener | Esposta |
|---|---|---|---|
| Pubblica | `/public` (+ il sensore legacy `/scuole.php`) | `PUBLIC_PORT` (8080) | sì, verso il reverse proxy |
| Privata | `/private` (nessuna route in fase 1) | `PRIVATE_PORT` (vuota = stessa porta della pubblica) | sì, se separata |
| Admin | `/api/admin` | `ADMIN_PORT` (8081) | **mai**: la raggiunge solo il nginx della console admin sulla rete interna del compose |

- Ogni listener è un'applicazione NestJS distinta che monta solo i moduli della sua superficie: una route di una superficie non esiste sulle altre (404). Ogni controller dichiara la superficie (`@Surface`) e, se privato o admin, lo scope (`@Scope`): un controller senza dichiarazione blocca l'avvio.
- I path non canonici (`//`, `..`, `%2e`, `%2f`, `%5c`, `\`, `;`, `%00`, doppia codifica, absolute-form) sono **rifiutati** con `400`, mai normalizzati; il routing è case-sensitive.
- Servizi del compose: `backend` (listener), `worker` (import pianificati, stessa immagine), `frontend-admin` (console React servita da nginx), `postgres`, `redis`. Il database sta su una rete interna senza egress.
- Import dei dataset nel worker: download solo HTTPS con DNS fissato e destinazioni private rifiutate, staging in Postgres, soglia (meno del 90% delle righe attive → attesa di conferma), attivazione per versione senza interrompere le letture, rollback da console.

## Endpoint `GET /public/scuole`

Anagrafe delle scuole MIUR, compatibile con il vecchio `scuole.php`.

| Parametro | Significato |
|---|---|
| `q` | sottostringa (senza distinzione maiuscole/minuscole) su nome o codice scuola |
| `provincia`, `regione`, `citta` | sottostringa sul valore maiuscolo |
| `direttivo` | `SI` = solo le sedi di direttivo |
| `istituto` | codice dell'istituto di riferimento (uguaglianza) |
| `grado` | lista separata da virgola, OR di sottostringhe (es. `infanzia,primaria`) |
| `limit` | default 200, massimo 1000 |

Parametri sconosciuti (form.io invia `skip`, `sort`, `select`…) sono ignorati. Risposta: array di `{label, value, codice_scuola, nome_scuola, codice_istituto_riferimento, denominazione_istituto, grado_istruzione, comune, provincia, indirizzo, email, sede_direttivo}`, ordinato per nome e poi troncato a `limit` (il legacy troncava prima di ordinare). Risposte 200 con `Cache-Control: private, max-age=3600`; errori sempre `no-store`. Prima del primo import riuscito l'endpoint risponde `503`, mai un array vuoto.

### Chiave pubblica `X-Api-Key`

Ogni consumatore (il sito, un singolo form, un ente terzo) ha una **chiave pubblica** creata dalla console admin (*Chiavi pubbliche*), con le **origini** (es. `https://www.comune.montesilvano.pe.it`) da cui può chiamare. La chiave va sempre nell'header `X-Api-Key`, **mai nella query string** (finirebbe nei log e nel `Referer`). Non è un segreto: arriva nel browser di chi apre il form e serve a identificare, revocare e misurare il consumatore.

- **Osservazione** (default): le richieste senza chiave, con chiave ignota o da un'origine non ammessa sono servite ma registrate in *Accessi non autorizzati*.
- **Obbligatoria**: chiave mancante, ignota o revocata → `401`; origine non ammessa → `403`. Si attiva dalla console dopo il periodo di osservazione.
- Il preflight CORS risponde con le origini ammesse di tutte le chiavi attive e `Access-Control-Allow-Headers: X-Api-Key`. Le chiamate da server (senza header `Origin`) sono ammesse solo per le chiavi con l'opzione «uso da server».

### Configurazione di un componente Select di form.io

Nella scheda **Data** del componente Select:

| Campo | Valore |
|---|---|
| Data Source Type | `URL` |
| Data Source URL | `https://api.comune.montesilvano.pe.it/public/scuole` |
| Request Headers | Key `X-Api-Key`, Value: la chiave del sito (`vpa1p.…`, copiata dalla console) |
| Value Property | `value` (codice meccanografico) |
| Item Template | `<span>{{ item.label }}</span>` |
| Filter Query / Search Query Name | filtri fissi e ricerca, es. `provincia=PESCARA` e `q` |

Lo stesso componente in JSON (estratto):

```json
{
  "type": "select",
  "key": "scuola",
  "label": "Scuola",
  "dataSrc": "url",
  "data": {
    "url": "https://api.comune.montesilvano.pe.it/public/scuole",
    "headers": [{ "key": "X-Api-Key", "value": "vpa1p.<id>.<segreto>" }]
  },
  "valueProperty": "value",
  "template": "<span>{{ item.label }}</span>",
  "searchField": "q",
  "filter": "provincia=PESCARA",
  "limit": 100,
  "lazyLoad": true
}
```

Il reverse proxy esterno sostituisce il body delle risposte non-2xx con una pagina HTML: il client vede lo status (`401`, `403`, `429`, `503`), non il JSON d'errore.

### Sensore `/scuole.php`

`/scuole.php` e `/api/scuole.php` (gli indirizzi del vecchio script) **non restituiscono dati**: rispondono sempre `410 Gone` con `{"errore": "Endpoint dismesso: usare /public/scuole con X-Api-Key"}`, `Cache-Control: no-store`, `Access-Control-Allow-Origin: *`, `Deprecation: true` e `Link: </public/scuole>; rel="successor-version"`, senza chiave e senza query al database. Ogni chiamata è registrata in *Client legacy* (origine CORS, `Referer`, IP troncato, user-agent troncato, contatore, primo e ultimo visto); da lì **Censisci** crea una chiave con quell'origine già ammessa (o la aggiunge a una chiave esistente). Quando la vista resta vuota per il periodo deciso, si chiede di togliere la regola dal proxy.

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

**Console admin** (`apps/frontend-admin`, React + Vite): `docker compose up -d` e poi http://localhost:3000 (in sviluppo LDAP è simulato, utente `admin`/`admin`). Il dev server inoltra `/api/admin` al listener admin del backend; `ADMIN_ORIGIN` deve restare `http://localhost:3000`. Il listener pubblico è su http://127.0.0.1:8080 (es. `curl -i http://127.0.0.1:8080/public/healthz`).

```bash
docker compose build frontend-admin
docker compose run --rm --no-deps frontend-admin pnpm test
docker compose run --rm --no-deps frontend-admin sh -c "pnpm lint && pnpm typecheck"
```

**Convenzione test.** Gli spec che richiedono Postgres/Redis si chiamano `*.integration.spec.ts` e girano con `test:integration` (nel job CI `integration`, con `TEST_DATABASE_URL` obbligatoria: senza, falliscono subito con un messaggio chiaro). Tutti gli altri `*.spec.ts` sono unitari, non toccano servizi esterni e girano con `test:unit` (job CI `unit`). Un spec DB con nome sbagliato fallirebbe nel job unit: non rinominarlo per farlo passare.

**E2E**: `bash e2e/run.sh` (Playwright sullo stack di produzione di prova, dettagli in [e2e/README.md](e2e/README.md)); in CI gira nella merge queue, prima di ogni merge.

**CI** (`.github/workflows/`): `tests.yml` (lint e type-check, unit, integration, e2e; il check richiesto è il job aggregatore `tests`), `security.yml` (dependency review, pnpm audit, Trivy su sorgenti e immagini), `release.yml` (immagini firmate, smoke ed e2e prima della pubblicazione), più autofix di sicurezza, Scorecard, validazione di `publiccode.yml` e pulizia di GHCR. Regole e comandi per chi sviluppa in [CLAUDE.md](CLAUDE.md) e [CONTRIBUTING.md](CONTRIBUTING.md).

## Deploy

Produzione su **Podman rootless** con stack Portainer da git (`main`) e immagini GHCR `ghcr.io/comune-di-montesilvano/varcopa-backend` (anche per il worker) e `varcopa-frontend-admin`, pubblicate da `release.yml` per ogni tag `vX.Y.Z`: firmate con cosign keyless, con SBOM e provenance SLSA.

1. Sul host, una volta: volume `varcopa-ldap-ca` con la CA dell'LDAP in `ca.pem` (istruzioni in `.env.example`, `LDAP_CA_FILE`; il compose la legge da lì senza altre variabili).
2. Variabili dello stack da `.env.example`: **ogni segreto generato** con il comando indicato accanto (`APP_ENCRYPTION_KEYS`, `ADMIN_SESSION_KEY`, password Postgres); `IMAGE_TAG` fissato a un tag di release (mai `latest`); `ADMIN_ORIGIN` = URL **https** da cui si apre la console; `PUBLISH_ADDR` = l'indirizzo del host su cui il reverse proxy raggiunge VarcoPA e solo quello, `ADMIN_PUBLISH_ADDR` = quello del proxy TLS della console (mai `0.0.0.0`; il default `127.0.0.1` vale solo con il proxy sullo stesso host); `LDAP_HOST=ldaps://…` (o `ldap://…:389` se l'AD non ha LDAPS: password in chiaro sulla rete, avviso nel log all'avvio), `LDAP_BASE_DN` e `LDAP_ADMIN_GROUP` = nome del gruppo AD degli admin (account di servizio `LDAP_BIND_DN` facoltativo: senza, ogni admin si autentica come `<utente>@<dominio>`); `TRUSTED_PROXY_CIDRS` verificato sul host reale (mai `0.0.0.0/0`).
3. Solo il compose di produzione: `-f docker-compose.yml` (o `COMPOSE_FILE=docker-compose.yml`). Senza, `docker compose up` caricherebbe anche `docker-compose.override.yml` (build locali, LDAP mock, porte del DB).
4. Prima di aggiornare lo stack: `scripts/verify-images.sh <tag>` (con `CONTAINER_CLI=podman` sul host) verifica firme e attestazioni delle due immagini.

```bash
podman compose -f docker-compose.yml --env-file .env pull
podman compose -f docker-compose.yml --env-file .env up -d
```

Console senza proxy TLS (test su IP, nessun record DNS): `ADMIN_SELF_SIGNED_TLS=true`, `ADMIN_PUBLISH_ADDR` raggiungibile dalla LAN e `ADMIN_ORIGIN=https://<IP>:<ADMIN_PORT_HOST>`. Il container della console serve https con un certificato autofirmato sulla stessa porta (http rediretto); il browser avvisa, si accetta una volta.

Versione in esercizio: `GET /public/status` → `{"status":"ok","version":"vX.Y.Z"}` (senza chiave e senza rate limit, adatto al monitoraggio), anche in fondo alla sidebar della console. Viene dal build-arg `APP_VERSION` delle immagini: con `IMAGE_TAG` non impostato (`latest`) è l'ultimo tag rilasciato.

Porte sull'host: listener pubblico su `PUBLISH_ADDR:PUBLIC_PORT_HOST` (default `127.0.0.1:20001`; durante il cutover `20003`, perché la 20001 resta al vecchio container, vedi [docs/cutover-scuole.md](docs/cutover-scuole.md)); console admin su `ADMIN_PUBLISH_ADDR:ADMIN_PORT_HOST` (default `127.0.0.1:20002`, solo LAN/VPN, dietro un proxy TLS che imposta `X-Forwarded-Proto`). Il listener admin del backend non è mai pubblicato. Le migrazioni del database girano all'avvio del backend.

## Sicurezza

- **Default deny**: ogni route dichiara superficie e scope, verificati all'avvio; nessuna garanzia è affidata al reverse proxy esterno.
- **Segreti a riposo** cifrati con AES-256-GCM, chiave per scopo derivata con HKDF-SHA-384 da un keyring con rotazione (`APP_ENCRYPTION_KEYS`), AAD che lega il valore a tabella, record e campo; decifratura fallita = errore, mai un fallback.
- **TLS in uscita** con Node 26 / OpenSSL 3.5: scambio chiavi ibrido post-quantum `X25519MLKEM768` offerto accanto ai gruppi classici.
- **Admin** via LDAP: `ldaps://` con certificato sempre verificato; `ldap://` in chiaro ammesso solo per AD senza LDAPS, con avviso all'avvio; ruoli `admin`/`viewer` da gruppi AD, sessione con cookie `HttpOnly; Secure; SameSite=Strict`, rate limit sul login, audit di ogni azione senza segreti.
- **Accessi non autorizzati** registrati su ogni superficie (401, 403, 400, 404, 405, 429, login falliti), con IP troncato (IPv4 /24, IPv6 /48) e retention 90 giorni.
- **Container** non-root, filesystem in sola lettura, `no-new-privileges`, nessuna capability, immagini pinnate per digest.
- **Supply chain**: Action pinnate per SHA, Dependabot con cooldown, Trivy e `pnpm audit` a ogni PR (immagini in merge queue), immagini firmate con SBOM e provenance.

Vulnerabilità: **non aprire una issue pubblica**, vedi [SECURITY.md](SECURITY.md).

## Licenza

Distribuito con licenza [EUPL-1.2](LICENSE). © Comune di Montesilvano.
