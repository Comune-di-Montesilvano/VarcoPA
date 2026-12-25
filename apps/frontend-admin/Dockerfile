# syntax=docker/dockerfile:1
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
# Versione di pnpm dal campo packageManager di package.json (unica fonte, letta anche da CI).
RUN corepack install
COPY apps/frontend-admin/package.json apps/frontend-admin/

RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts

COPY tsconfig.base.json ./
COPY apps/frontend-admin apps/frontend-admin

WORKDIR /app/apps/frontend-admin
RUN node_modules/.bin/tsc -b && node_modules/.bin/vite build \
    # CSP senza 'unsafe-inline': il build non deve contenere script o stili inline.
    && if grep -Eq '<script>|<script [^>]*>[^<]|<style|style=' dist/index.html; then \
         echo "index.html contiene script o stili inline (violano la CSP)" >&2; exit 1; fi

# ── Runtime ───────────────────────────────────────────────────────────────────
FROM nginxinc/nginx-unprivileged:1.31-alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e
# PKG_REFRESH (data del giorno, passata dalla pipeline di rilascio) invalida la
# cache del layer, cosi' `apk upgrade` prende le patch Alpine anche prima che
# l'immagine base venga ripubblicata. L'immagine gira come utente nginx (101).
ARG PKG_REFRESH=none
USER root
# openssl: certificato autofirmato della console (16-admin-tls.sh); la cartella
# del volume admin_tls e' dell'utente nginx (copiata nel volume al primo avvio).
RUN apk upgrade --no-cache \
 && apk add --no-cache openssl \
 && install -d -o 101 -g 101 -m 700 /var/lib/varcopa-admin-tls
USER 101
# Porta del listener admin del backend (sovrascrivibile dal compose).
ENV ADMIN_PORT=8081
# File statici di root, sola lettura per l'utente nginx.
COPY --from=build /app/apps/frontend-admin/dist /usr/share/nginx/html
# Template: 20-envsubst-on-templates.sh lo scrive in /etc/nginx/conf.d/default.conf.
COPY apps/frontend-admin/nginx/default.conf /etc/nginx/templates/default.conf.template
COPY apps/frontend-admin/nginx/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY --chmod=755 apps/frontend-admin/nginx/15-resolver.sh apps/frontend-admin/nginx/16-admin-tls.sh /docker-entrypoint.d/
EXPOSE 8080
