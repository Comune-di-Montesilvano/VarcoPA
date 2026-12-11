# VarcoPA — Design

Stato: **bozza da approvare** · Data: 2026-12-11

## 1. Intento

VarcoPA è il gateway API unico del Comune di Montesilvano. Sostituisce il
container `comune-api-proxy` (oggi solo un nginx che inoltra verso
`servizi.comune.montesilvano.pe.it/api/`) e ne eredita il CNAME
`api.comune.montesilvano.pe.it`.

Due facce:

- **Pubblica** (`/public`): dati non personali per il sito web e i moduli
  form.io (principio *once only*: l'utente sceglie la scuola da un elenco
  invece di digitare il codice meccanografico).
- **Privata** (`/private`): API autenticate verso gli applicativi interni
  (contabilità TINN e successivi) per distribuire dati comuni; in futuro proxy
  unico verso PDND al posto di un client PDND per applicativo.

È il container "jolly": deve accogliere nel tempo nuovi dataset e nuovi
moduli senza riscritture. **Safety first** è il vincolo che guida ogni scelta.

## 2. Obiettivi, non-obiettivi, anti-obiettivi

**Obiettivi (v1)**
- Migrare `scuole.php` con contratto di risposta compatibile per form.io.
- Interfaccia admin per gestire fonti dati (es. URL JSON MIUR, che cambia
  ogni anno scolastico), pianificazione aggiornamenti, stato ultimo import.
- Gestione client privati: API key con scope per modulo, revoca, audit.
- Architettura a moduli: aggiungere un dataset = aggiungere un modulo.

**Non-obiettivi (v1)**
- Proxy PDND (previsto nel modello, non implementato).
- Dati personali dei cittadini (assenti in v1).
- Migrazione di `__peep.php` / `webhhook_peep.php` (dismessi).

**Anti-obiettivi** (fallimento anche se "funziona")
- Una route privata raggiungibile da `/public`, per qualsiasi errore di proxy.
- Segreti (API key, chiave PDND) leggibili in chiaro da DB, log o admin.
- Il sito web che smette di funzionare quando la fonte MIUR è irraggiungibile.
- Una richiesta privata di cui non si sa quale client l'ha fatta.

## 3. Vincoli

- Repo pubblico GitHub `Comune-di-Montesilvano/VarcoPA`, licenza come
  ComunicaPA; `publiccode.yml` per il catalogo del riuso.
- Deploy come ComunicaPA: stack Portainer da git (`main`), podman rootless,
  immagini GHCR, `docker-compose.yml` prod + `docker-compose.override.yml` dev.
- Nessun tool installato sull'host: tutto gira in Docker.
- Reverse proxy esterno instrada `api.comune.montesilvano.pe.it/public` e
  `/private`.

## 4. Approcci considerati

| | Stack | Esito |
|---|---|---|
| **A** | NestJS + TypeScript, Postgres, Redis/BullMQ, React admin, monorepo pnpm (come ComunicaPA) | **Scelto**: riuso pipeline CI/CD, auth LDAP, settings cifrati, modulo `pdnd` già esistente in ComunicaPA come riferimento; i moduli Nest mappano i moduli VarcoPA |
| B | PHP (Slim/Laravel), come GIL | Scartato: continuità solo con `scuole.php`, pipeline da riscrivere, secondo modello auth/settings |
| C | Python FastAPI | Scartato: terzo stack da mantenere senza riuso |

Nome: **VarcoPA** (scelto dall'utente). Per il catalogo:
`localisedName: VarcoPA – API Gateway e Hub Dati dell'Ente` e keywords
`api gateway, pdnd, interoperabilità, open data, once only, form.io`.

## 5. Architettura

```
apps/backend/          NestJS (ESM) — API public/private, worker import, admin API
apps/frontend-admin/   React + Vite — gestione fonti, moduli, client, audit
packages/shared-types/ tipi condivisi
```

Servizi compose: `backend`, `frontend-admin`, `postgres`, `redis`.
Versioni allineate a ComunicaPA (Node 22+, NestJS 12, React 19, Vite 8,
Postgres 18, Redis 8, immagini pinnate per digest).

### 5.1 Listener: porta unica o separata (configurabile)

```
PUBLIC_PORT=8080          # sempre attivo
PRIVATE_PORT=             # vuoto = porta unica (default v1)
                          # valorizzato e diverso = listener privato separato
```

- **Porta unica (default)**: un listener; prefissi `/public/*` e `/private/*`.
- **Porta separata**: due istanze HTTP nello stesso processo; sul listener
  pubblico i moduli privati **non sono montati** (404, non 401). Il reverse
  proxy manda `/private` alla porta privata.

Garanzie valide in **entrambe** le modalità:
- Default deny: ogni route sotto `/private` passa da guard di autenticazione
  globale; una route senza decorator di scope esplicito non si avvia (check
  allo startup → exit 1).
- Le route pubbliche sono solo `GET`/`OPTIONS`, dichiarate esplicitamente.
- Opzionale `PRIVATE_ALLOWED_CIDRS` controllato dall'app, oltre all'allowlist
  del proxy; `TRUSTED_PROXY_CIDRS` definisce da chi accettare `X-Forwarded-For`.
- Path normalizzati e rifiuto di path ambigui (`..`, `%2f` codificati) prima
  del routing.

Passare da porta unica a separata = cambiare `.env` + regola proxy, nessun
cambio di codice.

### 5.2 Modello a moduli

Ogni modulo dati (es. `scuole`) dichiara:

| Campo | Esempio `scuole` |
|---|---|
| fonte/i | URL JSON MIUR (configurabile da admin, non nel codice) |
| connettore | HTTP JSON-LD (`@graph`) |
| normalizzatore | mapping campi `miur:*` → schema interno |
| tabella | `scuole` in Postgres (dati persistiti, non cache file) |
| pianificazione | cron configurabile (default giornaliero) |
| esposizione | pubblica (sì), privata (sì, scope `scuole:read`) |

Import come job BullMQ:
1. scarica in area di staging con limite dimensione e timeout;
2. valida schema e soglia minima di righe (es. non sotto il 90% del dataset
   precedente senza conferma admin);
3. swap atomico in transazione; il dataset precedente resta servito se
   l'import fallisce.
4. registra esito (righe, durata, errore) visibile in admin.

Il sito non dipende mai dalla raggiungibilità del MIUR in tempo reale.

### 5.3 Endpoint `scuole` (compatibilità)

`GET /public/scuole` con gli stessi parametri di `scuole.php`
(`q`, `provincia`, `regione`, `citta`, `direttivo`, `istituto`,
`grado` multiplo separato da virgola, `limit` max 1000 default 200) e stessa
forma della risposta (array di `{label, value, codice_scuola, nome_scuola,
codice_istituto_riferimento, denominazione_istituto, grado_istruzione, comune,
provincia, indirizzo, email, sede_direttivo}`), ordinato per nome.

Differenze volute: filtri eseguiti in SQL; `Cache-Control` mantenuto;
CORS non più `*` ma allowlist di origini gestita da admin UI (vedi 5.4.2).
Nessun alias `/scuole.php`: i form del sito vengono aggiornati al nuovo URL
contestualmente al cutover.

### 5.4 Sicurezza

- **Client privati**: API key generate dal sistema, mostrate una sola volta,
  salvate come hash; prefisso identificativo in chiaro per il lookup. Scope per
  modulo (`scuole:read`, `tinn:...`); scadenza opzionale; revoca immediata.
- **Admin**: LDAP/AD come ComunicaPA, con mock solo in dev e lock anti-mock
  dopo il primo avvio reale (stesso pattern `system.authRealSeen`).
- **Segreti in DB**: mai restituiti in chiaro dall'admin API. Vedi 5.4.1.

#### 5.4.1 Crittografia post-quantum

Requisito: tutta la crittografia scelta da VarcoPA deve resistere ad
attaccanti quantistici (CNSA 2.0 / NIST PQC come riferimento).

| Uso | Primitiva | Nota PQ |
|---|---|---|
| Cifratura segreti a riposo | AES-256-GCM, chiave derivata con HKDF-SHA-384 da `APP_ENCRYPTION_KEY` (256 bit) | Simmetrica a 256 bit: Grover la riduce a ~128 bit effettivi, resta sicura |
| Hash API key | HMAC-SHA-384 con pepper da env | Le key hanno ≥256 bit di entropia: non serve un KDF lento |
| Token di sessione admin / firme interne | HMAC-SHA-384, o ML-DSA-65 se serve firma asimmetrica | Niente RSA/ECDSA per firme proprie |
| Scambio chiavi TLS (pubblico) | Ibrido `X25519MLKEM768` sul reverse proxy | Protegge da *harvest now, decrypt later* |
| TLS in uscita (MIUR, PDND, connettori) | Ibrido ML-KEM preferito, fallback classico se il server remoto non lo supporta | Dipende dal server remoto |
| TLS interno app ↔ Postgres/Redis | Rete interna compose; se cifrata, ibrido ML-KEM | |

- **Crypto-agility**: ogni valore cifrato porta un header versionato
  (`v1:aes256gcm:hkdf-sha384:<kid>:...`) per ruotare chiavi e algoritmi senza
  migrazioni distruttive; comando di re-cifratura batch.
- **Vincolo esterno**: PDND impone RS256 per la `client_assertion`. Non è PQ e
  non dipende da noi; quella chiave resta isolata e cifrata come sopra.
- Il supporto ML-KEM/ML-DSA dipende dalla versione di OpenSSL nel runtime Node
  e nel reverse proxy: da verificare e pinnare in fase di piano.

#### 5.4.2 Origini, allowlist, alert e blocklist (lato pubblico)

- **Allowlist origini** gestita da admin UI (es. sito del Comune, host form.io).
  Richiesta con header `Origin` presente e non in allowlist → `403` lato
  server (non solo rifiuto CORS del browser) e conteggiata.
- **Richieste senza `Origin`** (script, server-to-server): ammesse sul
  pubblico, soggette a rate limit per IP, conteggiate per IP.
- **Contatori**: per origine sconosciuta e per IP (`Origin`, `Referer`, IP
  reale da `X-Forwarded-For` solo se il peer è in `TRUSTED_PROXY_CIDRS`,
  user-agent troncato), con primo/ultimo visto e totale. Aggregati per finestra
  temporale, non log per singola richiesta; retention configurabile.
- **Alert in dashboard**: badge e lista "fonti non autorizzate" con
  contatore; soglia configurabile per evidenziare picchi; stato
  nuovo/visto/ignorato.
- **Azioni da dashboard** su ogni voce: aggiungi ad allowlist, aggiungi a
  blocklist, ignora.
- **Blocklist** gestita da UI: per origine e per IP/CIDR, con motivo,
  autore, scadenza opzionale. Bloccati → `403` prima di qualsiasi
  elaborazione, conteggio mantenuto.
- Nota: `Origin`/`Referer` sono falsificabili da client non browser; la
  blocklist per origine ferma i siti terzi, quella per IP ferma gli script.
- Modifiche ad allowlist/blocklist applicate senza riavvio (cache in Redis
  invalidata) e registrate nell'audit admin.

#### 5.4.3 Principio di configurazione

Tutto ciò che è operativo si gestisce da admin UI (fonti, cron, moduli,
client, scope, finalità, allowlist, blocklist, soglie, retention). In `.env`
resta solo il bootstrap: segreti (`APP_ENCRYPTION_KEY`, pepper, credenziali
DB/Redis), porte (`PUBLIC_PORT`, `PRIVATE_PORT`), `TRUSTED_PROXY_CIDRS`,
connessione LDAP.
- **Audit**: ogni richiesta privata registra client, scope, route, esito,
  timestamp, IP; mai il payload. Ogni azione admin registrata. Retention
  configurabile.
- **Rate limit** distinto per pubblico (per IP) e privato (per client).
- **Header di sicurezza**, body size limit, timeout in uscita sui connettori,
  egress solo verso host delle fonti configurate (allowlist).
- Container non-root, filesystem read-only dove possibile, `no-new-privileges`.

### 5.5 Predisposizione PDND (non in v1)

Il modello dati prevede già:
- **Finalità**: entità `purpose` (con `purposeId` PDND) associabile ai client;
  un client può chiamare un e-service PDND solo con le finalità a lui
  assegnate.
- **Chiave client PDND** dell'ente come segreto cifrato, mai esportabile.
- Audit che lega richiesta interna → client → finalità → chiamata PDND
  (PDND vede l'ente, solo VarcoPA sa quale applicativo).
- Quando arriveranno dati personali (es. ANPR): nessuna cache dei payload,
  log senza dati, retention definita prima dell'attivazione.

Riferimenti: `ComunicaPA/apps/backend/src/pdnd`, `ComunicaPA/tinn/pdnd`.

### 5.6 CI/CD

Copia da ComunicaPA e adattamento: `tests.yml`, `release.yml` (GHCR, tag
`vX.Y.Z`, rebuild `latest`), `security.yml`, `scorecard.yml`,
`publiccode-validate.yml`, `ghcr-cleanup.yml`, `dependabot-automerge.yml`,
`trivy-version-check.yml`, `toolchain-version-check.yml`. Branch protection su
`main` con check richiesto, merge via PR.

## 6. Decisioni dell'utente

- Stack A, nome VarcoPA.
- `/public` e `/private` sullo stesso host, instradati dal reverse proxy.
- Porta unica per ora, split configurabile da `.env`.
- Riuso del CNAME `api.comune.montesilvano.pe.it`.
- v1 senza dati personali; PDND proxy come evoluzione futura.
- Nessun alias `/scuole.php`.
- Crittografia post-quantum (5.4.1).
- CORS ad allowlist gestita da UI; alert in dashboard per fonti non
  autorizzate con contatore; blocklist (5.4.2).
- Tutta la configurazione operativa da UI (5.4.3).
- Repo pubblico: https://github.com/Comune-di-Montesilvano/VarcoPA

## 7. Scelte lasciate al builder (proposte, correggibili)

- ORM/migrazioni: stessa scelta di ComunicaPA.
- Formato chiave API: `vpa_<prefisso>_<segreto>`.
- Cron di default import `scuole`: 03:00 giornaliero.
- Admin frontend minimale in v1 (fonti, import, client, audit).

## 8. Domande aperte

- Cosa serve esattamente a TINN (dataset, formato, frequenza) per il primo
  modulo privato.
