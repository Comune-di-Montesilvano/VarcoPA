#!/usr/bin/env bash
# Suite E2E sullo stack di PRODUZIONE di prova (dettagli in e2e/README.md):
#   1. genera in e2e/.e2e-state/ (gitignorato) CA di test, certificati, password e
#      segreti random, env file del compose;
#   2. costruisce in locale le immagini di produzione (stessi Dockerfile) con tag `e2e`;
#   3. avvia il progetto compose `varcopa-e2e` (docker-compose.yml +
#      e2e/docker-compose.e2e.yml: mai il progetto `varcopa`) e ne attende la salute;
#   4. lancia Playwright in un container sulla rete dello stack;
#   5. smonta sempre tutto (trap), salvo E2E_KEEP_STACK=1.
# Exit code = quello di Playwright. Artefatti in e2e/playwright-report e e2e/test-results.
# Uso: bash e2e/run.sh   (dalla root del repo; Git Bash su Windows, Linux/CI)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# Git Bash: nessuna riscrittura dei path unix passati a docker e openssl (-subj "/CN=...").
export MSYS_NO_PATHCONV=1

PROJECT="varcopa-e2e"
STATE="e2e/.e2e-state"
ENV_FILE="$STATE/env"
NET="${E2E_NET:-10.213}"
IMAGE_TAG="e2e"
REGISTRY="ghcr.io/comune-di-montesilvano"
# Stessa versione di @playwright/test in e2e/package.json (immagine pinnata per digest).
PW_IMAGE="mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe"
PW_CONTAINER="${PROJECT}-playwright"
NETWORK="${PROJECT}_varcopa-net"

if ! [[ "$NET" =~ ^[0-9]{1,3}\.[0-9]{1,3}$ ]]; then
  echo "E2E_NET deve essere nella forma a.b (es. 10.213)" >&2
  exit 2
fi

rand_hex() { od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'; }

COMPOSE=(docker compose -f docker-compose.yml -f e2e/docker-compose.e2e.yml -p "$PROJECT" --env-file "$ENV_FILE")

# Smontaggio del solo progetto varcopa-e2e per etichetta, senza file compose ne' env
# file (anche se lo stato di un run precedente e' andato perso): da una cartella vuota,
# cosi' compose non legge il .env di root ne' COMPOSE_FILE.
EMPTY_DIR="$(mktemp -d)"
down_project() {
  (cd "$EMPTY_DIR" && docker compose -p "$PROJECT" down -v --remove-orphans >/dev/null 2>&1) || true
}

cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  if docker inspect "$PW_CONTAINER" >/dev/null 2>&1; then
    rm -rf e2e/playwright-report e2e/test-results
    docker cp "$PW_CONTAINER:/work/e2e/playwright-report" e2e/playwright-report >/dev/null 2>&1 || true
    docker cp "$PW_CONTAINER:/work/e2e/test-results" e2e/test-results >/dev/null 2>&1 || true
    docker rm -f "$PW_CONTAINER" >/dev/null 2>&1 || true
  fi
  if [ "$rc" -ne 0 ] && [ -f "$ENV_FILE" ]; then
    echo "--- log dello stack (ultime 80 righe per servizio) ---" >&2
    "${COMPOSE[@]}" logs --no-color --tail 80 >&2 2>/dev/null || true
  fi
  if [ "${E2E_KEEP_STACK:-0}" != "1" ]; then
    down_project
    rm -rf "$STATE"
  fi
  rm -rf "$EMPTY_DIR"
  exit "$rc"
}
trap cleanup EXIT INT TERM

# Run precedente rimasto su (E2E_KEEP_STACK=1 o interrotto): smontato prima di rigenerare i segreti.
down_project
docker rm -f "$PW_CONTAINER" >/dev/null 2>&1 || true
rm -rf "$STATE"
mkdir -p "$STATE/ca-private" "$STATE/tls/ca" "$STATE/tls/edge" "$STATE/tls/miur" "$STATE/tls/ldap"

# --- CA di test e certificati (validi 2 giorni, mai committati) ---------------
CA_KEY="$STATE/ca-private/ca-key.pem"
CA_CERT="$STATE/tls/ca/ca.pem"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout "$CA_KEY" -out "$CA_CERT" -days 2 -subj "/CN=VarcoPA e2e test CA" \
  -addext "basicConstraints=critical,CA:TRUE" \
  -addext "keyUsage=critical,keyCertSign,cRLSign" \
  -addext "subjectKeyIdentifier=hash" 2>/dev/null

# leaf <dir> <nome file> <CN> <SAN...>
leaf() {
  local dir="$1" name="$2" cn="$3"
  shift 3
  local san
  san="$(printf 'DNS:%s,' "$@")"
  cat > "$STATE/ca-private/$name.ext" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=${san%,}
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
EOF
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -keyout "$dir/$name-key.pem" -out "$STATE/ca-private/$name.csr" -subj "/CN=$cn" 2>/dev/null
  openssl x509 -req -in "$STATE/ca-private/$name.csr" -CA "$CA_CERT" -CAkey "$CA_KEY" \
    -set_serial "0x$(rand_hex 16)" -days 2 -extfile "$STATE/ca-private/$name.ext" \
    -out "$dir/$name.pem" 2>/dev/null
  # Chiavi usa e getta lette da utenti non root dei container (nginx 101, ldap).
  chmod 644 "$dir/$name-key.pem" "$dir/$name.pem"
}
leaf "$STATE/tls/edge" edge api.e2e.test api.e2e.test admin.e2e.test
leaf "$STATE/tls/miur" miur miur.e2e.test miur.e2e.test
leaf "$STATE/tls/ldap" ldap ldap.e2e.test ldap.e2e.test
cp "$CA_CERT" "$STATE/tls/ldap/ca.pem"
chmod 644 "$CA_CERT" "$STATE/tls/ldap/ca.pem"
# Chromium si fida solo della chiave del certificato dell'edge (SPKI pin), non di ogni certificato.
EDGE_SPKI="$(openssl x509 -in "$STATE/tls/edge/edge.pem" -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64 -A)"

# --- Segreti random ------------------------------------------------------------
E2E_ADMIN_PASSWORD="$(rand_hex 16)"
E2E_VIEWER_PASSWORD="$(rand_hex 16)"
# TRUSTED_PROXY_CIDRS: edge (.10.10, proxy esterno del listener pubblico) e frontend-admin
# (.10.11, peer del listener admin: il suo nginx aggiunge l'IP dell'edge a XFF), come in produzione.
cat > "$ENV_FILE" <<EOF
IMAGE_TAG=$IMAGE_TAG
E2E_NET=$NET
POSTGRES_USER=varcopa_e2e
POSTGRES_PASSWORD=$(rand_hex 24)
POSTGRES_DB=varcopa_e2e
APP_ENCRYPTION_KEYS=e2e1:$(openssl rand -base64 32)
APP_ENCRYPTION_ACTIVE_KID=e2e1
ADMIN_SESSION_KEY=$(openssl rand -base64 48 | tr -d '\n')
ADMIN_ORIGIN=https://admin.e2e.test
TRUSTED_PROXY_CIDRS=$NET.10.10/32,$NET.10.11/32
PRIVATE_ALLOWED_CIDRS=
EGRESS_INTERNAL_ALLOW=$NET.11.10/32
LDAP_HOST=ldaps://ldap.e2e.test:636
LDAP_BIND_DN=cn=varcopa-svc,ou=services,dc=e2e,dc=test
LDAP_BIND_PASSWORD=$(rand_hex 16)
LDAP_BASE_DN=ou=people,dc=e2e,dc=test
LDAP_GROUP_ROLES=cn=varcopa-admin,ou=groups,dc=e2e,dc=test=admin;cn=varcopa-viewer,ou=groups,dc=e2e,dc=test=viewer
LDAP_CA_FILE=/run/varcopa/ldap-ca/ca.pem
LDAP_ROOT_PASSWORD=$(rand_hex 16)
E2E_ADMIN_PASSWORD=$E2E_ADMIN_PASSWORD
E2E_VIEWER_PASSWORD=$E2E_VIEWER_PASSWORD
EOF

# --- Immagini locali (stessi Dockerfile della produzione, mai pubblicate) -------
if [ "${E2E_SKIP_BUILD:-0}" != "1" ]; then
  docker build -q -f apps/backend/Dockerfile -t "$REGISTRY/varcopa-backend:$IMAGE_TAG" . >/dev/null
  docker build -q -f apps/frontend-admin/Dockerfile -t "$REGISTRY/varcopa-frontend-admin:$IMAGE_TAG" . >/dev/null
fi

# --- Stack ---------------------------------------------------------------------
"${COMPOSE[@]}" up -d --build --wait --wait-timeout 300

# --- Playwright ------------------------------------------------------------------
docker run -d --name "$PW_CONTAINER" --init --ipc=host \
  --network "$NETWORK" \
  -e CI="${CI:-}" \
  -e NODE_EXTRA_CA_CERTS=/work/e2e-ca.pem \
  -e E2E_EDGE_SPKI="$EDGE_SPKI" \
  -e E2E_ADMIN_PASSWORD="$E2E_ADMIN_PASSWORD" \
  -e E2E_VIEWER_PASSWORD="$E2E_VIEWER_PASSWORD" \
  "$PW_IMAGE" sleep infinity >/dev/null

# Nel container entrano SOLO i manifest del workspace, il pacchetto e2e (senza lo
# stato generato) e il certificato della CA: mai il resto del repo (es. il .env di root).
tar -cf - --exclude=node_modules --exclude=test-results --exclude=playwright-report --exclude=.e2e-state \
  package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc pnpm.yaml tsconfig.base.json e2e \
  | docker exec -i "$PW_CONTAINER" sh -c 'mkdir -p /work && tar -C /work -xf -'
docker exec -i "$PW_CONTAINER" sh -c 'cat > /work/e2e-ca.pem' < "$CA_CERT"

# corepack: stesso tarball e stesso sha256 dell'ADD in apps/backend/Dockerfile (unica fonte).
COREPACK_ADD=$(grep -A1 -m1 '^ADD --checksum=sha256:' apps/backend/Dockerfile)
COREPACK_SHA256=$(grep -oE 'sha256:[0-9a-f]{64}' <<<"$COREPACK_ADD" | cut -d: -f2)
COREPACK_URL=$(grep -oE 'https://registry\.npmjs\.org/corepack/-/corepack-[0-9]+\.[0-9]+\.[0-9]+\.tgz' <<<"$COREPACK_ADD")
if [ -z "$COREPACK_SHA256" ] || [ -z "$COREPACK_URL" ]; then
  echo "corepack: URL o sha256 non trovati in apps/backend/Dockerfile" >&2
  exit 1
fi
docker exec -w /work -e COREPACK_URL="$COREPACK_URL" -e COREPACK_SHA256="$COREPACK_SHA256" \
  "$PW_CONTAINER" bash -ec '
  curl -fsSL --retry 3 "$COREPACK_URL" -o /tmp/corepack.tgz
  echo "$COREPACK_SHA256  /tmp/corepack.tgz" | sha256sum -c --quiet -
  mkdir -p /usr/lib/node_modules/corepack
  tar -xzf /tmp/corepack.tgz --strip-components=1 -C /usr/lib/node_modules/corepack
  rm /tmp/corepack.tgz
  ln -sf /usr/lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack
  corepack enable pnpm
  COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack install >/dev/null
  pnpm install --filter e2e --frozen-lockfile --ignore-scripts >/dev/null
  cd e2e && ./node_modules/.bin/tsc --noEmit
'

rc=0
docker exec -w /work/e2e "$PW_CONTAINER" ./node_modules/.bin/playwright test || rc=$?
exit "$rc"
