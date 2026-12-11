#!/bin/sh
# Resolver di nginx per il nome `backend` (default.conf): il DNS della rete dei
# container, cioe' il primo nameserver di /etc/resolv.conf (Docker 127.0.0.11,
# podman aardvark-dns sul gateway). I successivi sono DNS dell'host, che non
# conoscono i nomi dei servizi. Scritto in /tmp: il filesystem puo' essere read-only.
set -eu
ns=$(awk '$1 == "nameserver" { print $2; exit }' /etc/resolv.conf)
case "$ns" in
  '' | *[!0-9A-Fa-f.:]*)
    echo "nameserver non valido in /etc/resolv.conf: '$ns'" >&2
    exit 1
    ;;
  *:*) ns="[$ns]" ;;
esac
mkdir -p /tmp/runtime-config
echo "resolver $ns valid=10s ipv6=off;" > /tmp/runtime-config/resolver.conf
