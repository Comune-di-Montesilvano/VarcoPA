#!/usr/bin/env bash
# scripts/smoke-stack.sh — smoke test dello stack di produzione (docker-compose.yml) gia'
# avviato con `up --wait`: servizi su, listener pubblico (healthz, sensore /scuole.php,
# /public/scuole che legge il DB migrato), console admin e suo proxy verso il listener
# admin, listener admin non raggiungibile dalla porta pubblica, filesystem in sola lettura.
# Usato da release.yml prima di pubblicare i tag; in locale:
#   docker compose -f docker-compose.yml -p smoke --env-file <env> up -d --wait
#   COMPOSE="docker compose -f docker-compose.yml -p smoke --env-file <env>" scripts/smoke-stack.sh
# Non tocca chiavi, fonti ne' import: nessuna chiamata verso Internet.
set -euo pipefail

COMPOSE=${COMPOSE:-docker compose -f docker-compose.yml}
PUBLIC=http://127.0.0.1:${PUBLIC_PORT_HOST:-20001}
# ADMIN_TLS=1: console in https con certificato autofirmato (ADMIN_TLS_SELF_SIGNED_HOSTS).
if [ "${ADMIN_TLS:-}" = 1 ]; then
  ADMIN=https://127.0.0.1:${ADMIN_PORT_HOST:-20002}
else
  ADMIN=http://127.0.0.1:${ADMIN_PORT_HOST:-20002}
fi

fail() {
  echo "::error::$*"
  $COMPOSE ps -a || true
  $COMPOSE logs --no-color --tail 80 || true
  exit 1
}
ok() { echo "OK  $*"; }

# status <url> [curl args...]: solo il codice HTTP (000 se la connessione fallisce).
status() {
  local url=$1
  shift
  curl -sS -o /dev/null -w '%{http_code}' "$@" "$url" 2>/dev/null || true
}

for svc in postgres redis backend worker frontend-admin; do
  state=$($COMPOSE ps -a --format '{{.State}}' "$svc")
  [ "$state" = running ] || fail "$svc in stato '$state'"
done
ok "servizi in esecuzione"

# Listener pubblico.
[ "$(status "$PUBLIC/public/healthz")" = 204 ] || fail "$PUBLIC/public/healthz non risponde 204"
legacy=$(curl -sS -D - "$PUBLIC/scuole.php") || fail "$PUBLIC/scuole.php non raggiungibile"
grep -qE '^HTTP/[0-9.]+ 410' <<<"$legacy" || fail "/scuole.php non risponde 410"
grep -q '"errore"' <<<"$legacy" || fail "/scuole.php senza body JSON d'errore"
# Nessun import ancora: 503 no-store (mai []). Prova che le migrazioni sono applicate.
[ "$(status "$PUBLIC/public/scuole")" = 503 ] || fail "/public/scuole senza versione attiva non risponde 503"
ok "listener pubblico: healthz, sensore /scuole.php (410), /public/scuole (503 senza import)"

# Versione dentro l'immagine (build-arg APP_VERSION): EXPECTED_VERSION dal workflow.
if [ -n "${EXPECTED_VERSION:-}" ]; then
  st=$(curl -sS "$PUBLIC/public/status") || fail "$PUBLIC/public/status non raggiungibile"
  case "$st" in
    *"\"version\":\"$EXPECTED_VERSION\""*) ok "versione in esercizio: $EXPECTED_VERSION" ;;
    *) fail "/public/status: versione attesa $EXPECTED_VERSION, risposta $st" ;;
  esac
fi

# Il listener admin non e' mai sul listener pubblico; path non canonici rifiutati.
code=$(status "$PUBLIC/api/admin/auth/me")
[ "$code" = 404 ] || fail "/api/admin sul listener pubblico: $code (atteso 404)"
code=$(status "$PUBLIC/public//scuole" --path-as-is)
[ "$code" = 400 ] || fail "path non canonico sul listener pubblico: $code (atteso 400)"
ok "listener admin non raggiungibile dalla porta pubblica, path non canonici rifiutati"

# Console admin: SPA servita e proxy /api/admin verso backend:8081 (sessione assente → 401).
[ "$(status "$ADMIN/" -k)" = 200 ] || fail "$ADMIN/ non servito"
code=$(status "$ADMIN/api/admin/auth/me" -k)
[ "$code" = 401 ] || fail "$ADMIN/api/admin/auth/me: $code (atteso 401: proxy verso il listener admin)"
ok "console admin e proxy verso il listener admin"
if [ "${ADMIN_TLS:-}" = 1 ]; then
  plain="http://127.0.0.1:${ADMIN_PORT_HOST:-20002}/"
  [ "$(status "$plain")" = 301 ] || fail "$plain: http in chiaro sulla porta TLS non rediretto (atteso 301)"
  ok "console in https con certificato autofirmato, http rediretto"
fi

# Flag del container (un `touch` fallirebbe comunque per i permessi di un utente non root).
for svc in postgres redis backend worker frontend-admin; do
  ro=$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$($COMPOSE ps -q "$svc")")
  [ "$ro" = true ] || fail "filesystem di $svc scrivibile: read_only non applicato"
done
ok "filesystem in sola lettura"

# Il messaggio informativo dello script ipv6 di nginx menziona "read-only file system?".
if $COMPOSE logs --no-color | grep -iE 'EROFS|read-only file system|EACCES|permission denied' | grep -v 10-listen-on-ipv6; then
  fail "errori di filesystem nei log"
fi
ok "nessun errore di filesystem nei log"
