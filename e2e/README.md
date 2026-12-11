# E2E Playwright

Prova end-to-end della fase 1 sullo **stack di produzione** (`docker-compose.yml`,
`NODE_ENV=production`, stessa validazione della configurazione) più l'overlay
`e2e/docker-compose.e2e.yml`, con Playwright in un container. Niente Node sull'host,
nessuna porta pubblicata, stack dev mai toccato.

## Lancio

```bash
bash e2e/run.sh            # dalla root del repo, Git Bash (Windows) o Linux/CI
```

Lo script:

1. genera in `e2e/.e2e-state/` (gitignorato, cancellato a fine run) una **CA di test**
   (validità 2 giorni), i certificati di `edge`, `miur-mock` e `ldap`, le password LDAP e i
   segreti dell'app (`APP_ENCRYPTION_KEYS`, `ADMIN_SESSION_KEY`, password Postgres) random,
   e l'env file del compose;
2. costruisce le immagini con gli stessi Dockerfile della produzione, tag locale
   `ghcr.io/comune-di-montesilvano/varcopa-*:e2e` (mai pubblicate; `E2E_SKIP_BUILD=1` per
   riusare quelle già costruite);
3. avvia il progetto compose **`varcopa-e2e`** (mai `varcopa`) e attende la salute dei servizi;
4. avvia `mcr.microsoft.com/playwright:v<versione>-noble` (pinnata per digest, stessa versione
   di `@playwright/test`) sulla rete `varcopa-net`, vi copia solo i manifest del workspace, il
   pacchetto `e2e` e il certificato della CA, installa il pacchetto dal lockfile, `tsc --noEmit`,
   `playwright test`;
5. copia report e risultati in `e2e/playwright-report` e `e2e/test-results`, poi `down -v`
   dello stack e cancellazione di `e2e/.e2e-state` (`trap`, anche su errore o Ctrl+C;
   `E2E_KEEP_STACK=1` lascia su stack e stato per ispezionarli, poi rilanciare `run.sh` o
   `docker compose ... -p varcopa-e2e down -v`).

Exit code = quello di Playwright. Su errore stampa le ultime righe di log di ogni servizio.

## Stack

| Servizio | Ruolo |
|----------|-------|
| `edge` | proxy TLS di prova (nginx-unprivileged, stesso digest di frontend-admin): `https://api.e2e.test` → `backend:8080`, `https://admin.e2e.test` → `frontend-admin:8080`; scrive `X-Forwarded-For`. IP fisso `<E2E_NET>.10.10` in `TRUSTED_PROXY_CIDRS` (con `frontend-admin`, `.10.11`, peer del listener admin) |
| `miur-mock` | open data MIUR in HTTPS (certificato della CA di test): `miur-full.json` (= fixture del Task 8, 24 righe valide) e `miur-ridotto.json` (primi 13 record, 12 valide: sotto la soglia del 90%). IP fisso `<E2E_NET>.11.10` = unica voce di `EGRESS_INTERNAL_ALLOW`, sulla rete `varcopa-worker` del worker |
| `ldap` | OpenLDAP 2.6 (Alpine pinnata per digest, `fixtures/ldap/`) solo in `ldaps://ldap.e2e.test:636`; `e2e-admin` nel gruppo `cn=varcopa-admin` (→ admin), `e2e-viewer` in `cn=varcopa-viewer` (→ viewer), `e2e-nogroup` senza gruppo; account di servizio `cn=varcopa-svc,ou=services` |
| backend, worker, frontend-admin, postgres, redis | immagini e configurazione di produzione; `NODE_EXTRA_CA_CERTS` e `LDAP_CA_FILE` = CA di test montata al posto del volume `varcopa-ldap-ca` |

Subnet fisse `<E2E_NET>.10.0/24`, `.11.0/24`, `.12.0/24` (default `E2E_NET=10.213`,
sovrascrivibile se in conflitto con reti esistenti); gli IP dinamici (Playwright compreso)
stanno nella metà alta delle subnet.

Fiducia TLS: Node (`request`, global setup) verifica la catena con la CA in
`NODE_EXTRA_CA_CERTS`; Chromium si fida della sola chiave del certificato di `edge`
(`--ignore-certificate-errors-spki-list`, SPKI calcolato da `run.sh`), niente
`ignoreHTTPSErrors`. Le pagine dei siti che usano l'API (`https://sito.e2e.test`,
`https://altro-sito.e2e.test`) sono route intercettate di Playwright: origini https vere
per il browser, senza server.

## Flussi

`global-setup.ts`: attende lo stack attraverso il proxy, login API come `e2e-admin`,
modalità osservazione, import del file completo (dataset attivo per tutti i test).

| Spec | Cosa verifica |
|------|---------------|
| `admin-import` | login LDAP da UI, fonte → mock, «Importa ora» → Riuscito, cruscotto senza «Nessun dato attivo»; file ridotto → «In attesa di conferma» (pubblico invariato) → conferma (pubblico 12 righe) → ripristino (24); il viewer non vede azioni di modifica |
| `admin-keys` | chiave creata da UI, token dal dialogo; in obbligatoria `GET /public/scuole` con `X-Api-Key` e `Origin` ammessa → 200 + CORS, segreto alterato → 401; passaggio a obbligatoria con conferma, revoca da UI → 401 |
| `public-scuole` | pagina del sito con fetch alla form.io (header `X-Api-Key`): preflight vero (CDP) e GET riusciti, nessun errore CORS in console; origine non ammessa in obbligatoria → fetch bloccata dal browser, 403 fuori dal browser; parametri extra di form.io accettati |
| `legacy-sensor` | `/scuole.php` → 410 senza dati, chiamata registrata in «Client legacy» con l'origine e il contatore; «Censisci» aggiunge l'origine a una chiave esistente |
| `rejections` | 404, 400 (path non canonico), 405, chiave mancante (in osservazione: 200) → righe in «Accessi non autorizzati», ognuna con l'origine unica della richiesta del test; `e2e-nogroup` (password valida, nessun gruppo mappato) → login 401 registrato come «Login fallito» |
| `surface-isolation` | `/api/admin/*` mai serviti dal listener pubblico (via proxy e diretto `backend:8080`); il nginx della console non inoltra `/api/` diversi da `/api/admin/` |

Regole: ogni test prepara lo stato che gli serve (chiavi con nome unico, modalità impostata e
ripristinata in `finally`), un solo worker (stack condiviso), nessun `waitForTimeout` (solo
`expect.poll`/`toPass`: le osservazioni sono scritte ogni 10 s), un retry solo in CI. Le
chiamate dati usano sempre una chiave valida: il rate limit senza chiave (60/min per IP, tutto
il traffico arriva da un solo IP) non entra in gioco.

Il pacchetto non ha uno script `test`: `pnpm -r test` non lo esegue. In CI gira nel job `e2e`
di `.github/workflows/tests.yml` (report e risultati caricati solo se fallisce); il job
`lint+typecheck` ne fa il type-check e controlla che `@playwright/test` e l'immagine di
`run.sh` abbiano la stessa versione (si aggiornano sempre insieme, con il digest da
`docker buildx imagetools inspect`).
