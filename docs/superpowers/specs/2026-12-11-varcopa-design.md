# VarcoPA — Design

Stato: **bozza rev. 2 (post-revisione), da approvare** · Data: 2026-12-11
Repo: https://github.com/Comune-di-Montesilvano/VarcoPA

## 1. Intento

VarcoPA è il gateway API e hub dati unico del Comune di Montesilvano.
Sostituisce il container `comune-api-proxy` (oggi un nginx che inoltra verso
`servizi.comune.montesilvano.pe.it/api/`) e ne eredita il CNAME
`api.comune.montesilvano.pe.it`.

Modello: **VarcoPA raccoglie i dati e li distribuisce**. Una sola
configurazione, un solo punto di verità: invece di far scaricare a ogni
applicativo gli stessi dati (es. ProntoPA scarica già per conto suo
l'anagrafe scuole MIUR) o di dare a ogni applicativo un proprio accesso a
sistemi pesanti (TINN, PDND), lo fa VarcoPA una volta per tutti.

Tre superfici:

- **Pubblica** (`/public`): dati non personali per il sito web e i moduli
  form.io (principio *once only*: l'utente sceglie la scuola da un elenco
  invece di digitare il codice meccanografico).
- **Privata** (`/private`): API autenticate per gli applicativi interni
  (ProntoPA, contabilità e altri su TINN, …); in futuro proxy unico verso
  PDND e TINN.
- **Admin**: interfaccia di gestione, mai esposta su Internet.

È il container "jolly": deve accogliere nel tempo nuovi dataset e nuovi
moduli senza riscritture. **Safety first** è il vincolo che guida ogni scelta.

## 2. Obiettivi, non-obiettivi, anti-obiettivi

**Obiettivo v1 (unico)**: far funzionare `scuole` end-to-end per spegnere il
vecchio container. Tutto il resto viene dopo (vedi §9 Roadmap).

v1 comprende:
- `GET /public/scuole` compatibile con `scuole.php` (§5.3).
- Import MIUR robusto: fonte (URL che cambia ogni anno scolastico),
  pianificazione, stato e storico import gestiti da admin UI.
- Chiavi pubbliche (`X-Api-Key`) con origini ammesse per chiave, gestite da
  admin UI, con modalità osservazione → obbligatoria (§5.4.2).
- Admin con login LDAP, audit delle azioni admin.
- Fondamenta che le fasi successive non devono riscrivere: modello a moduli,
  crittografia (§5.4.1), regole di routing e path (§5.1), listener separati.

**Non-obiettivi v1**: client privati e API key, contatori/alert/blocklist in
dashboard, TINN, PDND, dati personali dei cittadini, migrazione di
`__peep.php` / `webhhook_peep.php` (dismessi).

**Anti-obiettivi** (fallimento anche se "funziona")
1. Una route privata o admin raggiungibile da Internet, per qualsiasi errore
   di configurazione del proxy. Verifica: test che chiamano il listener
   pubblico con varianti di path (maiuscole, codifiche, `//`, `..`) e
   ricevono solo 400/404.
2. Segreti (API key, chiave PDND, credenziali fonti) leggibili in chiaro da
   DB, log, backup o admin.
3. Il sito che smette di funzionare quando MIUR è irraggiungibile o un import
   è difettoso.
4. Una richiesta privata servita senza che resti traccia di quale client
   l'ha fatta.

## 3. Vincoli

- Repo pubblico, licenza EUPL-1.2 come ComunicaPA; `publiccode.yml`.
- Deploy come ComunicaPA: stack Portainer da git (`main`), **podman
  rootless**, immagini GHCR, `docker-compose.yml` prod +
  `docker-compose.override.yml` dev. Niente tool sull'host.
- **Reverse proxy esterno**: nginx datato, in aggiornamento, **non gestito da
  noi**, lo stesso di ComunicaPA. Limiti noti
  (`ComunicaPA/docs/claude/http-proxy-perf.md`):
  - sostituisce il body delle risposte non-2xx con una pagina HTML;
  - limita i body a ~1 MB;
  - comportamento su `X-Forwarded-For`, normalizzazione URI, cache e TLS
    post-quantum non verificabile da noi.
  Conseguenza: VarcoPA **non deve affidare la propria sicurezza al proxy**;
  ogni garanzia vale anche se il proxy è configurato male.
- Instradamento previsto: `api.comune.montesilvano.pe.it/public` e
  `/private` verso VarcoPA.

## 4. Approcci considerati

| | Stack | Esito |
|---|---|---|
| **A** | NestJS + TypeScript, Postgres, Redis/BullMQ, React admin, monorepo pnpm (come ComunicaPA) | **Scelto**: stesso stack, stesse pipeline, stesso modello di deploy; modulo `pdnd` di ComunicaPA come riferimento |
| B | PHP (Slim/Laravel), come GIL | Scartato: pipeline da riscrivere, secondo modello auth/settings |
| C | Python FastAPI | Scartato: terzo stack senza riuso |

Nome: **VarcoPA**. Per il catalogo del riuso:
`localisedName: VarcoPA – API Gateway e Hub Dati dell'Ente`, keywords
`api gateway, pdnd, interoperabilità, open data, once only, form.io`.

**Cosa si riusa davvero da ComunicaPA** (verificato in revisione):
- *Si riusa*: versioni toolchain, EUPL-1.2, hardening del compose, pattern
  `system.authRealSeen`, struttura del modulo `pdnd` (RS256), struttura dei
  workflow CI.
- *Si riscrive* (in ComunicaPA non rispetta questo design):
  - cifratura settings (`settings-crypto.ts`: HKDF da `JWT_SECRET`, niente
    kid/AAD, fallback silenzioso su decifratura fallita);
  - default deny delle route (in ComunicaPA è `@Public()` + guard per
    controller, fail-open; il controllo è uno spec, non un check di startup);
  - client API (SHA-256 senza pepper, senza prefisso/scope/scadenza);
  - `trust proxy`, helmet, throttler, CORS (assenti o cablati);
  - LDAP (`LDAP_STARTTLS` non usato, `LDAP_TLS_SKIP_VERIFY=true` in prod).

## 5. Architettura

```
apps/backend/          NestJS (ESM) — listener public/private/admin
apps/worker/           stesso codice, entrypoint worker: import e job pianificati
apps/frontend-admin/   React + Vite — gestione fonti, import, allowlist, audit
packages/shared-types/ tipi condivisi
```

Servizi compose: `backend`, `worker`, `frontend-admin`, `postgres`, `redis`.
Il worker è un servizio separato: un import pesante non rallenta le risposte
pubbliche. Runtime **Node 26** (`node:26-alpine`, OpenSSL ≥ 3.5, richiesto da
§5.4.1), NestJS 12, React 19, Vite 8, Postgres 18, Redis 8, immagini pinnate
per digest.

### 5.1 Listener e routing

Tre ruoli, mappati su porte configurabili da `.env`:

| Ruolo | Variabile | Pubblicata verso il proxy? |
|---|---|---|
| public | `PUBLIC_PORT` (8080) | sì |
| private | `PRIVATE_PORT` (vuoto = stessa porta di public) | sì, se separata |
| admin | `ADMIN_PORT` (8081) | **mai**: raggiunta solo dal container `frontend-admin` sulla rete interna compose |

- **Admin sempre separato**, anche in v1. Il nginx di `frontend-admin`
  inoltra solo `/api/admin/*` al listener admin (non tutto `/api/`, come fa
  ComunicaPA). L'admin è raggiungibile solo da LAN/VPN tramite la porta del
  frontend admin; hostname interno da definire al deploy.
- **v1: public e private sulla stessa porta** per la messa in esercizio
  veloce. In v1 non esistono route private, quindi la porta unica non espone
  nulla. Prima di attivare la prima route privata (fase 3): o si separa
  `PRIVATE_PORT`, o l'app rifiuta di avviarsi in porta unica con
  `PRIVATE_ALLOWED_CIDRS` vuoto (exit 1). Obiettivo a regime: porte separate
  in produzione.
- **Separazione strutturale**: ogni listener è un'applicazione Nest distinta
  (`NestFactory.create` per ruolo) che monta solo i moduli del suo ruolo;
  servizi condivisi (pool DB, client Redis) in un modulo comune, istanziato una
  volta. Una route di un ruolo non esiste sugli altri listener (404).
- **Default deny verificato allo startup**: ogni controller dichiara il ruolo
  (`@Surface('public'|'private'|'admin')`) e, se privato/admin, lo scope;
  controller senza dichiarazione → exit 1. La classe di sicurezza viene dai
  metadata, mai da confronti sul path.
- **Path: rifiuto, non normalizzazione.** Il proxy ha già instradato secondo la
  sua interpretazione; normalizzare dopo crea il bypass. Sulla stringa grezza
  della request-target → `400` per: `%2e`, `%2f`, `%5c`, `\`, `//`, `;`,
  `%00`, doppia codifica, absolute-form, segmenti `.`/`..`. Routing
  **case-sensitive e strict** (`/PRIVATE/x` → 404).
- Metodi: public solo `GET`/`HEAD`/`OPTIONS`.
- Unica eccezione al prefisso `/public` sul listener pubblico: `/scuole.php`
  (§5.3), dichiarato esplicitamente come route legacy, case-sensitive.

### 5.2 Modello a moduli

Tre tipi di modulo, stessa struttura (dichiarazione + configurazione da UI):

- **Dataset** (v1: `scuole`): VarcoPA importa da una fonte esterna, salva,
  espone. Dichiara fonte, connettore, normalizzatore, tabelle, pianificazione,
  esposizione (pubblica/privata + scope).
- **Upstream proxy** (futuro: PDND, TINN): VarcoPA è l'unico client di un
  sistema esterno e lo rende disponibile a più applicativi interni con
  autorizzazione per scope/finalità e audit.
- **Distribuzione in uscita** (futuro, eventuale): VarcoPA spinge dati verso
  un sistema (es. inoltro verso ComunicaPA come hub di comunicazione). Previsto
  nel modello, nessun impegno.

**Import dei dataset** (job BullMQ nel worker):
1. Download con timeout, limite dimensione, solo https (vedi §5.4.4).
2. Parsing e validazione schema su **staging in Postgres** (sopravvive ai
   riavvii).
3. Controllo soglia: meno del 90% delle righe della versione attiva → il
   candidato resta in attesa di conferma admin, non viene attivato.
4. Attivazione: righe **versionate** (`dataset_version_id`) + puntatore alla
   versione attiva aggiornato in transazione. Nessun `TRUNCATE`: le letture
   pubbliche non si fermano. La versione precedente resta per rollback da UI;
   pulizia delle versioni oltre le ultime N.
5. Esito (righe, durata, errore) e storico in admin.
- **Lock** per dataset: cron, import manuale e job riconsegnati da BullMQ non
  si sovrappongono.
- **Bootstrap**: primo import riuscito = condizione di go-live. Senza versione
  attiva l'endpoint risponde `503` con `Cache-Control: no-store`, mai `[]`.
- **Allarme** in dashboard admin su import fallito o dataset più vecchio di
  una soglia configurabile.

### 5.3 Endpoint `scuole`

`GET /public/scuole`. Consumatori: oggi solo il sito pubblico (form.io); in
fase 3 anche ProntoPA via `/private`, al posto del suo download autonomo.

**Contratto** (stesso di `scuole.php`, verificato con confronto dal vivo):
- Parametri: `q` (sottostringa case-insensitive su nome o codice),
  `provincia`, `regione`, `citta` (sottostringa su valore maiuscolo),
  `direttivo` (`SI` = solo sedi direttivo), `istituto` (uguaglianza su codice
  istituto di riferimento), `grado` (lista separata da virgola, OR di
  sottostringhe), `limit` (default 200, max 1000).
- Parametri sconosciuti (form.io invia `skip`, `sort`, `select`, …):
  **ignorati**, mai 400.
- Risposta: array di `{label, value, codice_scuola, nome_scuola,
  codice_istituto_riferimento, denominazione_istituto, grado_istruzione,
  comune, provincia, indirizzo, email, sede_direttivo}`.
- **Differenza voluta**: il legacy tronca a `limit` *prima* di ordinare
  (sottoinsieme dipendente dall'ordine del file MIUR); VarcoPA ordina per nome
  e poi applica `limit`. Più corretto, risultati diversi quando i risultati
  superano il limite.
- Dimensione: 1000 record ≈ 400 KB, sotto il limite ~1 MB del proxy.
- Cache: risposte 200 `Cache-Control: private, max-age=3600` + `Vary: Origin,
  X-Api-Key` (solo cache del browser: una cache condivisa a monte
  servirebbe la risposta saltando il controllo della chiave); errori sempre
  `no-store`.
- **Path legacy `/scuole.php` come sensore** (fase 1): serve a scovare i
  client rimasti non aggiornati o non censiti.
  - Il reverse proxy instrada `api.comune.montesilvano.pe.it/scuole.php` (e
    `/api/scuole.php`, come oggi) verso il listener pubblico di VarcoPA al
    posto del vecchio container.
  - **Non restituisce dati**: risponde sempre `410 Gone` con
    `{ "errore": "Endpoint dismesso: usare /public/scuole con X-Api-Key" }`,
    `Cache-Control: no-store` e `Access-Control-Allow-Origin: *` (così anche
    un client browser vede l'errore invece di un errore CORS opaco). Nessuna
    chiave richiesta, nessuna query al DB.
  - **Ogni chiamata viene registrata** come "client legacy": origine CORS
    (header `Origin`, cioè il sito che chiama dal browser; vuoto per
    chiamate server), `Referer`, IP troncato, user-agent troncato, aggregati
    con primo/ultimo visto e contatore. Vista dedicata in dashboard admin.
  - Dalla vista, azione **"censisci"**: crea una chiave pubblica con
    quell'origine già tra le ammesse (o la aggiunge a una chiave esistente),
    così l'origine CORS registrata diventa direttamente configurazione.
  - Header `Deprecation: true` e `Link: </public/scuole>; rel="successor-version"`.
  - Nessun interruttore: il path resta un sensore finché il proxy lo
    instrada; quando la vista legacy resta vuota per un periodo deciso
    dall'admin, si chiede di togliere la regola dal proxy.
- **Cutover** (ordine obbligato: dal passo 3 i client non aggiornati
  smettono di funzionare):
  1. VarcoPA in esercizio, primo import riuscito, confronto dal vivo con
     l'originale senza differenze, chiave del sito creata.
  2. Proxy: `/public` (e `/private`) verso VarcoPA; il vecchio container
     resta acceso e continua a servire `/scuole.php`.
  3. Form del sito aggiornati al nuovo URL con chiave e verificati.
  4. Proxy: `/scuole.php` e `/api/scuole.php` verso VarcoPA (410 +
     registrazione). Vecchio container spento.
  5. Vista legacy per trovare i client non censiti e censirli; vista vuota
     per il periodo deciso → regola `/scuole.php` tolta dal proxy; chiavi
     pubbliche da osservazione a obbligatorie.

### 5.4 Sicurezza

#### 5.4.1 Crittografia post-quantum

Ambito: **riservatezza** (protezione da *harvest now, decrypt later*).
Riferimento: NIST FIPS 203 (ML-KEM) e FIPS 204 (ML-DSA), scambio chiavi ibrido
come da prassi TLS attuale. Non CNSA 2.0 (richiederebbe ML-KEM-1024/ML-DSA-87).

| Uso | Scelta |
|---|---|
| Segreti a riposo | AES-256-GCM; chiave per scopo derivata con HKDF-SHA-384; **AAD** = versione + kid + tabella + id record + campo (un ciphertext non è spostabile su un'altra riga) |
| Chiavi master | **keyring** in env: `APP_ENCRYPTION_KEYS=kid1:<256 bit>,kid2:…` + `APP_ENCRYPTION_ACTIVE_KID`; re-cifratura batch da comando |
| Formato valore cifrato | `v1:<kid>:<nonce>:<ciphertext+tag>`; decifratura fallita = **errore**, mai fallback su env/default |
| Hash API key (fase 3) | HMAC-SHA-384 con pepper **versionato** (`API_KEY_PEPPERS=p1:…`), versione salvata con l'hash |
| Sessione admin | token HMAC-SHA-384 con chiave ≥ 384 bit (RFC 7518 §3.2), cookie `HttpOnly; Secure; SameSite=Strict`, revocabile lato server, scadenza breve |
| TLS in uscita (MIUR, PDND, TINN) | runtime con OpenSSL ≥ 3.5: offre `X25519MLKEM768` accanto ai gruppi classici, sceglie il server. **Nessun fallback applicativo** a "solo classico" (downgrade inducibile). Prova contro ogni fonte; eventuale deroga esplicita per fonte, registrata |
| LDAP admin | solo `ldaps://` con CA verificata in produzione; altrimenti exit 1 |
| Proxy → VarcoPA | hop interno in HTTP oggi; TLS ibrido dipende dall'aggiornamento del proxy (non nostro). Fino ad allora: porte pubblicate solo verso l'indirizzo del proxy |
| TLS verso Internet | gestito dal proxy esterno: `X25519MLKEM768` da richiedere a chi lo gestisce nell'aggiornamento in corso |

**Eccezioni dichiarate** (non PQ, fuori dal nostro controllo o solo
autenticazione): certificati TLS pubblici, `client_assertion` RS256 imposta da
PDND, firme cosign delle immagini, AD. La chiave PDND resta cifrata come sopra.

#### 5.4.2 Chiavi pubbliche e origini (v1)

- **Chiave pubblica** per ogni consumatore del lato pubblico (sito, singoli
  form, eventuali enti terzi), inviata nell'header **`X-Api-Key`** (mai in
  query string: finirebbe in log, cronologia, `Referer`). Configurata negli
  header della sorgente URL del componente Select di form.io (supporto da
  verificare sulla versione in uso prima dell'implementazione).
- **Non è un segreto**: arriva nel browser di chiunque apra il form. Serve a
  identificare il consumatore, revocarlo/ruotarlo singolarmente, applicare
  rate limit e statistiche per chiave. Non autorizza nulla di sensibile e
  vale solo su `/public`. Non ferma chi la copia e usa `curl` falsificando
  `Origin`: per quello resta il rate limit.
- **Origini ammesse per chiave**, gestite da admin UI; seed: chiave del sito
  con il dominio del sito del Comune.
- Le chiavi pubbliche restano rileggibili dall'admin (parte segreta cifrata
  con §5.4.1, non solo hash): vanno ricopiate nella configurazione dei form.
- **Preflight CORS**: `X-Api-Key` è un header non semplice, il browser manda
  `OPTIONS` senza chiave. Il preflight risponde con l'unione delle origini
  ammesse di tutte le chiavi attive, `Access-Control-Allow-Headers:
  X-Api-Key`, `Access-Control-Max-Age: 600`.
- **Modalità osservazione** (default al go-live, almeno una settimana):
  richieste senza chiave, con chiave ignota o da origine non ammessa per la
  chiave sono servite ma registrate (aggregate, IP troncato); poi passaggio a
  **obbligatoria** da UI.
- In modalità obbligatoria: chiave mancante/ignota/revocata → `401`; origine
  non ammessa per la chiave → `403`; sempre con header CORS (altrimenti il
  browser mostra solo un errore opaco) e `no-store`. `Origin: null` = non
  ammessa. Richieste senza `Origin` (script, server) con chiave valida:
  ammesse, se la chiave lo consente (flag per chiave "uso server").
- **Fail-open controllato**: se Redis non risponde, chiavi, origini e rate limit
  usano l'ultima copia in memoria del processo; il pubblico continua a
  rispondere.

#### 5.4.2-bis Registrazione di ogni chiamata non autorizzata (v1)

Ogni richiesta rifiutata o non autorizzata, su qualunque listener, viene
registrata, in entrambe le modalità (osservazione e obbligatoria):
- chiave mancante, ignota, revocata o di tipo sbagliato (`401`);
- origine non ammessa per la chiave (`403`);
- path non canonico (`400`), metodo non ammesso (`405`), route inesistente
  (`404`, es. scansioni di `/private/...` o `/admin`);
- rate limit superato (`429`);
- login admin fallito (anche nell'audit admin);
- in modalità osservazione, le richieste che sarebbero state rifiutate.

Dati registrati: tipo, chiave (id, se presente), origine CORS, `Referer`,
path (troncato), IP troncato, user-agent troncato, aggregati per giorno con
contatore, primo/ultimo visto; cardinalità limitata come §5.4.3. Vista
"Accessi non autorizzati" in dashboard admin già in v1, filtrabile per tipo;
alert, soglie e blocklist arrivano in fase 2.

#### 5.4.3 Contatori, alert, blocklist (fase 2)

- Contatori per origine non ammessa e per IP, aggregati per finestra
  temporale. **Cardinalità limitata** (tetto di voci, valori troncati e
  validati, mai resi come link).
- **IP troncati** (IPv4 /24, IPv6 /48); **retention 90 giorni** per contatori
  e audit. Nessuna valutazione DPO richiesta (decisione dell'ente).
- Alert in dashboard con soglia configurabile; azioni: aggiungi ad
  allowlist, blocca, ignora.
- **Blocklist per IP/CIDR** con motivo, autore, scadenza. Nessuna blocklist
  per origine: ciò che non è in allowlist è già bloccato.
- Modifiche applicate senza riavvio e registrate nell'audit admin.

#### 5.4.4 Chiamate in uscita dei connettori

L'URL delle fonti lo scrive l'admin da UI: un'allowlist "degli host
configurati" non protegge da una sessione admin compromessa. Quindi:
- solo `https`;
- DNS risolto e fissato prima della connessione; rifiutati loopback, range
  privati, link-local, metadata cloud;
- redirect disattivati (o ciascuno rivalidato con le stesse regole);
- destinazioni interne (es. TINN in LAN) ammesse solo se elencate nel
  bootstrap `.env` (`EGRESS_INTERNAL_ALLOW`);
- errori mostrati in admin senza il body della risposta remota.

#### 5.4.5 IP del client

- `TRUSTED_PROXY_CIDRS` in `.env`. Se il peer TCP è fidato, l'IP client è il
  **primo indirizzo non fidato leggendo `X-Forwarded-For` da destra**;
  altrimenti XFF è ignorato.
- Porte del compose pubblicate solo sull'indirizzo/rete del proxy (o
  firewall host).
- **Da verificare sull'host reale**: con podman rootless l'IP sorgente può
  essere riscritto; se il peer è uguale per tutti, rate limit e blocklist per
  IP sono inaffidabili e vanno dichiarati tali.
- In v1 l'IP serve solo a rate limit e statistiche, mai ad autorizzare. In
  fase 3 `PRIVATE_ALLOWED_CIDRS` diventa controllo d'accesso solo dopo questa
  verifica.

#### 5.4.6 Admin

- Login LDAP/AD (`ldaps://`), gruppi AD → ruoli (`admin`, `viewer`); mappatura
  in `.env` bootstrap.
- Mock LDAP solo in dev: rifiutato con `NODE_ENV=production`, oltre al lock
  `system.authRealSeen`.
- Rate limit sui tentativi di login.
- Audit di ogni azione admin (chi, cosa, quando, valore prima/dopo senza
  segreti).

#### 5.4.7 Audit delle richieste private (fase 3)

- Scrittura nel percorso della richiesta: se l'audit fallisce la richiesta
  fallisce (`503`). Mai richieste servite senza traccia.
- Registrati anche i tentativi falliti (key ignota/revocata/scaduta) con il
  prefisso della key.
- Mai il payload.

#### 5.4.8 Contratto d'errore

Il proxy sostituisce i body non-2xx con HTML: il client riceve lo status ma
non il JSON. Quindi gli errori pubblici si basano sullo **status code**; il
body JSON è informativo. Per le API private (fase 3) valutare il pattern di
ComunicaPA `external/v2` (sempre 200 con esito nel body) se il proxy non viene
aggiornato.

#### 5.4.9 Configurazione

Tutto l'operativo da admin UI (fonti, cron, moduli, allowlist, soglie,
client, scope, finalità, blocklist). In `.env` solo bootstrap: keyring e
pepper, credenziali DB/Redis, `PUBLIC_PORT`/`PRIVATE_PORT`/`ADMIN_PORT`,
`TRUSTED_PROXY_CIDRS`, `PRIVATE_ALLOWED_CIDRS`, `EGRESS_INTERNAL_ALLOW`,
LDAP e mappatura gruppi.

Hardening container: utente non-root, filesystem read-only dove possibile,
`no-new-privileges`, tmpfs con `mode=` (podman).

### 5.5 Predisposizione PDND e TINN (fase 4+)

- Modulo upstream proxy (§5.2): VarcoPA unico client PDND/TINN dell'ente,
  condiviso da più applicativi.
- **Finalità**: entità `purpose` (`purposeId` PDND, ambiente
  collaudo/produzione) assegnata ai client; un client usa solo le sue.
- Chiave client PDND cifrata (§5.4.1), mai esportabile.
- Audit che lega applicativo → finalità → chiamata PDND, e identità
  dell'utente finale dove il pattern la richiede (AUDIT_REST_02, vedi
  `signAgidJwt` in ComunicaPA `pdnd-auth.service.ts`).
- Con dati personali (es. ANPR): nessuna cache dei payload, log senza dati,
  retention definita prima dell'attivazione.

### 5.6 CI/CD

Base: workflow di ComunicaPA `main`, adattati:
- `tests.yml` in ComunicaPA gira solo su `merge_group`: in VarcoPA va eseguito
  anche su `pull_request` finché non c'è una merge queue (altrimenti il check
  richiesto non gira mai).
- Copiati e adattati: `release.yml`, `security.yml`, `security-alerts.yml`,
  `security-autofix.yml`, `scorecard.yml`, `publiccode-validate.yml`,
  `ghcr-cleanup.yml`, `dependabot-automerge.yml`, `trivy-version-check.yml`,
  `toolchain-version-check.yml`, più gli `scripts/` che usano.
- Prerequisiti org: GitHub App del bot installata sul repo,
  `BOT_CLIENT_ID`/`BOT_PRIVATE_KEY` (anche come secret Dependabot), action
  consentite. Branch protection su `main` con check richiesto, merge via PR.

## 6. Decisioni dell'utente

- Stack A, nome VarcoPA, repo pubblico.
- `/public` e `/private` sullo stesso host, instradati dal reverse proxy.
- Porta unica public/private in v1 per la messa in esercizio veloce; porte
  separate come obiettivo. Admin su listener separato mai esposto.
- Riuso del CNAME `api.comune.montesilvano.pe.it`.
- Modello hub: VarcoPA raccoglie e distribuisce; TINN centralizzato in
  VarcoPA perché lo useranno più applicativi; distribuzione in uscita
  possibile in futuro.
- `/scuole.php` riconvertito in sensore dei client legacy: risponde sempre
  `410` senza dati e registra ogni chiamata (origine CORS inclusa). Lo script
  legacy non viene usato in nessun modo.
- Compatibilità verificata confrontando dal vivo le risposte dell'originale e
  di VarcoPA; in CI test sul contratto.
- Test per tutto (unit, integrazione, e2e) eseguiti dalla CI.
- Dati MIUR aggiornati ogni 24 ore; se il download fallisce resta servita
  l'ultima versione e il download viene ritentato.
- Crittografia post-quantum (§5.4.1).
- Chiavi pubbliche in header `X-Api-Key` con origini ammesse per chiave, da
  UI (fase 1); alert, contatori e blocklist da dashboard (fase 2).
- Tutta la configurazione operativa da UI.
- IP troncati, retention 90 giorni, nessun DPO coinvolto.
- **Priorità: prima `scuole` funzionante**, per spegnere il vecchio container.

## 7. Scelte del builder (correggibili)

- ORM/migrazioni: come ComunicaPA.
- Formato chiavi: pubblica `vpa1p.<id base32>.<segreto base64url>`, privata
  (fase 3) `vpa1s.<id base32>.<segreto base64url>` (separatore `.`, non
  ambiguo; il tipo è nel prefisso, una chiave privata usata su `/public` o
  viceversa viene rifiutata).
- Cron import `scuole`: 03:00 giornaliero; versioni conservate: ultime 3.
- Soglia alert dataset vecchio: 3 giorni.
- Durata modalità osservazione: decisa da admin, minimo consigliato 7 giorni.

## 8. Domande aperte (non bloccano v1)

- Hostname interno dell'admin (al deploy).
- Cosa serve a TINN e ai suoi applicativi (fase 4).
- Tempi dell'aggiornamento del proxy (TLS PQ, gestione errori).

## 9. Roadmap

| Fase | Contenuto | Esito |
|---|---|---|
| **1 (v1)** | `scuole` pubblico + sensore `/scuole.php`, import, admin (fonti, import, chiavi pubbliche e origini, client legacy, audit admin), CI/CD | vecchio container spento |
| 2 | Contatori, alert, blocklist IP in dashboard | |
| 3 | Client privati, API key, scope, audit richieste; porte separate; ProntoPA consuma `scuole` | |
| 4 | Upstream proxy TINN | |
| 5 | Upstream proxy PDND (finalità, AUDIT_REST_02) | |
