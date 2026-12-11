# Cutover `scuole`: da `scuole.php` a VarcoPA

Runbook della messa in esercizio di `GET /public/scuole` al posto del vecchio container di `scuole.php` (spec §5.3 "Cutover"). L'ordine dei passi è obbligato: **dal passo 4 i client non aggiornati smettono di ricevere dati**. Ogni passo ha una verifica; non si passa al successivo finché la verifica non è superata.

Ruoli: **admin VarcoPA** (console e stack Portainer), **gestore del proxy** (reverse proxy esterno di `api.comune.montesilvano.pe.it`, non gestito da noi), **redazione del sito** (form form.io).

## 0. Prima del deploy: verifiche sul host reale

Da fare una volta, sul server di produzione (Podman rootless, stack Portainer da git).

- [ ] **Solo il compose di produzione**: stack avviato con `-f docker-compose.yml` (o `COMPOSE_FILE=docker-compose.yml`), mai con `docker-compose.override.yml` (build locali, LDAP mock, porte del DB).
- [ ] **`IMAGE_TAG` fissato a un tag di release** (`vX.Y.Z`), mai `latest`; prima di ogni aggiornamento `CONTAINER_CLI=podman scripts/verify-images.sh <tag>`.
- [ ] **Segreti generati** con i comandi di `.env.example` (`APP_ENCRYPTION_KEYS`, `ADMIN_SESSION_KEY`, password Postgres); mai i valori di esempio (il backend li rifiuta in production).
- [ ] **`ADMIN_ORIGIN`** = URL **https** da cui si apre la console (cookie di sessione `Secure`); il proxy TLS davanti alla console imposta `X-Forwarded-Proto: https`.
- [ ] **Porta pubblica solo verso il proxy** (spec §5.4.5): `PUBLISH_ADDR` = l'indirizzo del host su cui il reverse proxy raggiunge VarcoPA, e solo quello (il default `127.0.0.1` va bene solo se il proxy gira sullo stesso host); `ADMIN_PUBLISH_ADDR` = l'indirizzo da cui la raggiunge il proxy TLS della console (LAN/VPN). Mai `0.0.0.0`; in alternativa firewall del host che ammette solo il proxy. Verifica: dal proxy `curl -i http://<PUBLISH_ADDR>:<PUBLIC_PORT_HOST>/public/healthz` → `204`, da un'altra macchina della LAN connessione rifiutata.
- [ ] **Listener admin mai pubblicato**: sul host sono in ascolto solo `PUBLISH_ADDR:PUBLIC_PORT_HOST` (listener pubblico) e `ADMIN_PUBLISH_ADDR:ADMIN_PORT_HOST` (console, solo LAN/VPN). Verifica: `ss -ltnp` sul host e `podman port <container backend>` (solo `8080/tcp`).
- [ ] **IP sorgente dietro Podman rootless** (spec §5.4.5). Il backend vede come peer TCP del listener pubblico:
  - con **pasta** (default di Podman 5) l'IP reale del proxy;
  - con **rootlessport / slirp4netns** un indirizzo del gateway della rete del compose, uguale per tutti i client.

  Verifica: `podman info --format '{{.Host.RootlessNetworkCmd}}'` e `podman network inspect varcopa_varcopa-net` (subnet e gateway); poi una chiamata a `/public/scuole` **senza chiave** attraverso il proxy, da un IP noto, e lettura della riga in *Accessi non autorizzati* (IP troncato). Impostare `TRUSTED_PROXY_CIDRS` con il solo peer osservato (IP del proxy `/32`, oppure la subnet della rete del compose se il peer è il gateway), più il nginx di `frontend-admin` per il listener admin (subnet di `varcopa_varcopa-net`). **Mai `0.0.0.0/0`**. Se il peer è il gateway, rate limit e statistiche per IP valgono solo grazie a `X-Forwarded-For` del proxy: annotarlo.
- [ ] **Default route dei container su due reti**: `backend` (rete dati `internal` + `varcopa-net`) e `worker` (rete dati + `varcopa-worker`) devono uscire dalla rete esterna (netavark). Verifica: `podman exec <container> ip route` mostra `default via` il gateway della rete esterna, non della rete dati; in pratica il primo import MIUR riesce (worker) e il login LDAP riesce (backend).
- [ ] Volume della CA LDAP preparato (`.env.example`, `LDAP_CA_FILE`) e login admin LDAP riuscito con un utente di un gruppo `admin`.

### Porta durante il cutover

Il vecchio container occupa la porta **20001** del host e deve restare acceso (e poi fermo ma non rimosso) durante il cutover: VarcoPA gira per **tutto il cutover** con `PUBLIC_PORT_HOST=20003` e il proxy viene puntato su `<PUBLISH_ADDR>:20003` per tutti e quattro i path (`/public` e `/private` al passo 2, `/scuole.php` e `/api/scuole.php` al passo 4). Nessun cambio di porta durante il cutover (sarebbe un disservizio di `/public`). Dopo la dismissione del vecchio container restare su 20003 va bene; spostarsi su 20001 è facoltativo e richiede una finestra concordata con il gestore del proxy (redeploy con `PUBLIC_PORT_HOST=20001` e cambio di destinazione dei quattro path nello stesso momento).

## 1. VarcoPA in esercizio, dati e chiave del sito

- [ ] **Fonte MIUR**: in *Fonti* l'URL del dataset scuole è quello dell'anno scolastico corrente. L'URL seminato dalla migrazione è un'istantanea datata (`SCUANAGRAFESTAT20262720260901.json`): se sul portale open data MIUR ne esiste uno più recente, aggiornarlo e salvare.
- [ ] **Primo import riuscito**: in *Import* «Importa ora», esito riuscito e versione attiva; `/public/scuole` smette di rispondere `503`.
- [ ] **Chiave del sito creata** dalla console in *Chiavi pubbliche*: **nessuna chiave è precaricata**. Origini ammesse = dominio del sito (es. `https://www.comune.montesilvano.pe.it`); «uso da server» solo se servono chiamate senza `Origin`. Copiare la chiave (`vpa1p.…`) per la redazione: si può rileggere in seguito con «Mostra chiave».
- [ ] **Modalità di accesso = osservazione** (*Accessi non autorizzati*): resta così fino al passo 5.

## 2. Primo controllo, prima di toccare il proxy: confronto dal vivo

Con `scripts/compare/compare-legacy.mjs` (Node puro, nessuna dipendenza) contro l'**istanza di produzione** di VarcoPA, raggiunta direttamente sulla porta del host, e il legacy ancora in servizio. Prerequisito: VarcoPA ha importato lo stesso URL MIUR del legacy. La chiave va **in variabile d'ambiente, mai come argomento** (finirebbe nella history e nell'elenco dei processi):

```bash
# sul host di produzione, dalla cartella del repo. Niente Node sull'host: il Node
# dell'immagine backend gia' verificata (verify-images.sh) e in esercizio.
# stessi valori delle variabili dello stack Portainer
IMAGE_TAG=vX.Y.Z PUBLISH_ADDR=<indirizzo verso il proxy> PUBLIC_PORT_HOST=20003
read -rs VARCOPA_API_KEY; export VARCOPA_API_KEY
podman run --rm --network host --entrypoint node -e VARCOPA_API_KEY \
  -v "$PWD/scripts/compare:/compare:ro" \
  "ghcr.io/comune-di-montesilvano/varcopa-backend:${IMAGE_TAG}" \
  /compare/compare-legacy.mjs \
    https://api.comune.montesilvano.pe.it/scuole.php \
    "http://${PUBLISH_ADDR}:${PUBLIC_PORT_HOST}/public/scuole"
echo "exit=$?"
```

- [ ] **Exit 0 obbligatorio**: nessuna differenza su nessuna query. Con differenze ci si ferma e si analizza.
- [ ] Le query `provincia=PESCARA` e `grado=primo grado` **non sono ancora state eseguite contro la produzione**: questo è il primo run che le copre.

Differenze **volute**, note e non segnalate come errore dalle query dello script:

| Caso | Legacy | VarcoPA |
|---|---|---|
| Risultati oltre `limit` | tronca *prima* di ordinare (sottoinsieme dipendente dall'ordine del file MIUR) | ordina per nome e *poi* tronca |
| Parametro ripetuto (`provincia=PE&provincia=TE`) | vale l'ultimo | ignorato |
| `limit=abc` | 1 riga | 200 righe (default) |
| Cache | - | `Cache-Control: private, max-age=3600` (+ `Vary: Origin, X-Api-Key`) |

## 3. Richiesta al gestore del proxy

Testo da inviare (adattare porte e indirizzo del host):

> Per `api.comune.montesilvano.pe.it` chiediamo di instradare verso il nuovo servizio VarcoPA (host `<PUBLISH_ADDR>`, porta `20003`; il vecchio container resta sulla `20001`) i path:
>
> - `/public` e `/private` (prefissi, con tutto ciò che segue) — **subito** (passo 2);
> - `/scuole.php` e `/api/scuole.php` — **al nostro segnale** (passo 4), al posto del vecchio container.
>
> Il path va inoltrato così com'è, senza normalizzazioni o riscritture; `X-Forwarded-For` aggiunto in coda e `Host` originale. Nell'aggiornamento in corso chiediamo di valutare lo scambio chiavi TLS ibrido post-quantum **`X25519MLKEM768`** accanto ai gruppi classici.

Limiti noti del proxy, da tenere presenti nelle verifiche: **sostituisce il body delle risposte non-2xx con una pagina HTML** (i client vedono lo status, `401`/`403`/`410`/`429`/`503`, non il JSON d'errore di VarcoPA) e **limita i body a ~1 MB** (1000 scuole ≈ 400 KB, sotto il limite).

## 4. Cutover (spec §5.3)

1. [ ] **Passi 0–2 completati**: VarcoPA in esercizio, primo import riuscito, confronto dal vivo con exit 0, chiave del sito creata.
2. [ ] **Proxy: `/public` e `/private` verso VarcoPA.** Il vecchio container resta acceso e continua a servire `/scuole.php`.
   Verifica: `curl -i https://api.comune.montesilvano.pe.it/public/healthz` → `204`; `curl -i -H "X-Api-Key: $VARCOPA_API_KEY" -H "Origin: https://www.comune.montesilvano.pe.it" "https://api.comune.montesilvano.pe.it/public/scuole?citta=MONTESILVANO"` → `200` con un array e `Access-Control-Allow-Origin`. Ripetere qui la verifica dell'IP sorgente del passo 0 attraverso il proxy.
3. [ ] **Form del sito aggiornati** dalla redazione: Data Source URL `https://api.comune.montesilvano.pe.it/public/scuole`, header `X-Api-Key` con la chiave del sito (configurazione completa nel README, «Configurazione di un componente Select di form.io»). Verifica: ogni form carica l'elenco dal dominio del sito, nessun errore CORS nella console del browser, nessuna nuova riga per l'origine del sito in *Accessi non autorizzati*.
4. [ ] **Proxy: `/scuole.php` e `/api/scuole.php` verso VarcoPA** (risposta `410` + registrazione). **Vecchio container spento ma non rimosso** (vedi Rollback). VarcoPA resta su 20003: nessun cambio di porta.
   Verifica: `curl -i https://api.comune.montesilvano.pe.it/scuole.php` → `410`; la chiamata compare in *Client legacy*.
5. [ ] **Client legacy**: dalla vista *Client legacy* si trovano i client non censiti e si censiscono («Censisci» crea o aggiorna una chiave con quell'origine). Quando la vista resta vuota per il periodo deciso dall'admin, si chiede al gestore del proxy di **togliere la regola `/scuole.php`**.

## 5. Da osservazione a obbligatoria

- [ ] Osservazione per **almeno 7 giorni** dal passo 3, controllando *Accessi non autorizzati* e *Client legacy*: nessuna origine legittima senza chiave o non ammessa.
- [ ] In *Accessi non autorizzati* «Passa a obbligatoria». Il server **rifiuta l'obbligatoria se non c'è almeno una chiave attiva**.
- [ ] Verifica: senza chiave `/public/scuole` → `401`; da un'origine non ammessa → `403`; il sito continua a funzionare.
- [ ] Attenzione: in obbligatoria **revocare l'ultima chiave attiva blocca il sito** (la console lo segnala prima di confermare). Per ruotare la chiave del sito: crearne una nuova, aggiornare i form, poi revocare la vecchia.

## Rollback

Fino a quando VarcoPA non è stabile il vecchio container resta **fermo ma non rimosso** (immagine e configurazione intatte).

- Problema dopo il passo 2 o 3: chiedere al gestore del proxy di riportare `/public` e `/private` alla configurazione precedente; i form già aggiornati vanno riportati al vecchio URL.
- Problema dopo il passo 4: riavviare il vecchio container (porta 20001, libera perché VarcoPA è su 20003) e chiedere di instradare di nuovo `/scuole.php` e `/api/scuole.php` (e se serve `/public`) verso `20001`.
- Problema dopo il passo 5 (obbligatoria): «Torna a osservazione» in *Accessi non autorizzati* ripristina subito il servizio ai client senza chiave, senza toccare il proxy.
- Aggiornamento di VarcoPA difettoso: rimettere in `IMAGE_TAG` il tag precedente e ridistribuire lo stack.

### Import difettoso (rollback dei dati)

Un import difettoso si annulla dalla console (*Import*, «Ripristina versione precedente») senza interrompere le letture. Cosa succede dopo:

- Il **contenuto** della versione annullata (impronta sha-256 delle righe normalizzate) viene **rifiutato** per il dataset. Gli import successivi, pianificati o manuali, che scaricano lo stesso file lo scartano con esito «Rifiutato (ripristinato)», senza creare né attivare versioni; la dashboard lo segnala finché la fonte non cambia.
- La **pianificazione resta attiva**: quando il MIUR corregge il file (contenuto diverso) il nuovo import è normale (soglia del 90%, eventuale conferma). Non serve disabilitare la fonte.
- Un import con contenuto **identico alla versione attiva** non crea una nuova versione (esito «Invariato»): le versioni conservate per il rollback non vengono consumate dagli import notturni ripetuti.
- Ripristinare di nuovo una versione il cui contenuto era stato rifiutato ne toglie il rifiuto.
- Riattivare dalla console un contenuto rifiutato **non è previsto** in questa fase (nessun flusso di conferma). Se serve davvero (il file era corretto), un admin con accesso al DB toglie il rifiuto e poi lancia «Importa ora»:

  ```bash
  podman exec -it <container postgres> psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -c "delete from dataset_rejected_hashes where dataset = 'scuole'"
  ```

## Manutenzione annuale

- **Ogni anno scolastico** il MIUR pubblica il dataset a un **URL nuovo**: aggiornarlo in *Fonti* (l'URL seminato è un'istantanea datata). Finché non si aggiorna, VarcoPA continua a servire l'ultima versione importata e gli import notturni risultano «Invariato» (la dashboard non può sapere che esiste un file più recente: controllare il portale MIUR a inizio anno scolastico).
- Prima di cambiare l'URL in produzione si può ripetere il confronto del passo 2 solo se anche il legacy è ancora attivo; altrimenti si verifica il numero di righe dell'import (soglia del 90% rispetto alla versione attiva) e lo si conferma da *Import* se resta in attesa.
