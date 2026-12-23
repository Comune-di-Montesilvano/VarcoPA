#!/bin/sh
# Sviluppo: tsc ricompila in dist a ogni modifica, node --watch riavvia il processo.
# Un errore di tipo si vede nel log e non ferma il container. exec: node riceve i segnali.
set -u
rm -rf dist
node_modules/.bin/tsc -p tsconfig.build.json
node_modules/.bin/tsc -p tsconfig.build.json --watch --preserveWatchOutput &
exec node --watch --enable-source-maps dist/main.js
