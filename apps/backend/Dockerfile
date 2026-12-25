# syntax=docker/dockerfile:1
# Immagine di produzione del backend: la usano sia `backend` (ROLE=api, default)
# sia `worker` (ROLE=worker) in docker-compose.yml. Per lo sviluppo: Dockerfile.dev.
# ── Build ─────────────────────────────────────────────────────────────────────
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
# corepack dal tarball del registry npm, verificato con sha256 (niente `npm install` senza hash).
ADD --checksum=sha256:6d6d915f2ff791d251248003ba839842735be525adec278f7058755c51f5ef60 \
    https://registry.npmjs.org/corepack/-/corepack-0.37.0.tgz /tmp/corepack.tgz
RUN mkdir -p /usr/local/lib/node_modules/corepack \
    && tar -xzf /tmp/corepack.tgz --strip-components=1 -C /usr/local/lib/node_modules/corepack \
    && rm /tmp/corepack.tgz \
    && ln -sf ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
    && corepack enable
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc pnpm.yaml ./
# Versione di pnpm (con hash sha512, verificato da corepack) dal campo packageManager
# di package.json: unica fonte, letta anche da pnpm/action-setup nei workflow.
RUN corepack install
COPY apps/backend/package.json apps/backend/

RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts

COPY tsconfig.base.json ./
COPY apps/backend apps/backend

WORKDIR /app/apps/backend
RUN node_modules/.bin/tsc -p tsconfig.build.json

# Albero deploy con sole dipendenze di produzione.
WORKDIR /app
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm --filter backend deploy --prod --ignore-scripts --legacy /prod/backend

# ── Runtime ───────────────────────────────────────────────────────────────────
# Stessa base per digest (Node 26, OpenSSL >= 3.5 per ML-KEM, spec §5.4.1).
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
# PKG_REFRESH (data del giorno, passata dalla pipeline di rilascio) invalida la
# cache del layer: senza, `apk upgrade` resterebbe congelato e le patch Alpine
# non entrerebbero finche' l'immagine base non viene ripubblicata.
# npm/npx/corepack (e yarn, assente in questo digest ma presente in altre
# immagini node) non servono a runtime (CMD = node): rimossi per non portarsi
# dietro le CVE delle loro dipendenze bundled.
ARG PKG_REFRESH=none
RUN apk upgrade --no-cache && apk add --no-cache tzdata \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
       /usr/local/lib/node_modules/corepack /usr/local/bin/corepack \
       /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
ARG APP_VERSION=dev
ENV APP_VERSION=${APP_VERSION} NODE_ENV=production TZ=Europe/Rome
WORKDIR /app
# Codice di proprieta' di root: l'utente node lo legge ma non lo modifica
# (in produzione il filesystem e' comunque read-only).
COPY --from=build /prod/backend /app
# Mount point del volume named con la CA LDAP (docker-compose.yml, LDAP_CA_FILE):
# esiste nell'immagine (root, 755: node legge, non scrive; il mount e' comunque :ro).
RUN mkdir -p /run/varcopa/ldap-ca
USER node
EXPOSE 8080 8081
CMD ["node", "dist/main.js"]
