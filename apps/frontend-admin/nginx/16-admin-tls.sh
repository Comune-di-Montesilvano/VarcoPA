#!/bin/sh
# TLS autofirmato della console, per l'uso senza un proxy TLS davanti (es. solo
# IP in LAN, nessun record DNS). ADMIN_TLS_SELF_SIGNED_HOSTS = IP e/o nomi con
# cui si apre la console, separati da virgola. Vuota = http sulla 8080, come
# dietro un proxy TLS. Chiave e certificato nel volume
# /var/lib/varcopa-admin-tls: riusati ai riavvii (l'eccezione del browser si
# accetta una volta), rigenerati se cambiano gli host o a 30 giorni dalla
# scadenza. La configurazione del listener va in /tmp (filesystem read-only).
set -eu
dir=/var/lib/varcopa-admin-tls
out=/tmp/runtime-config/listen.conf
mkdir -p /tmp/runtime-config

hosts=$(printf '%s' "${ADMIN_TLS_SELF_SIGNED_HOSTS:-}" | tr -d ' ')
if [ -z "$hosts" ]; then
  echo 'listen 8080;' > "$out"
  exit 0
fi

san=''
cn=''
old_ifs=$IFS
IFS=,
for h in $hosts; do
  [ -n "$h" ] || continue
  case "$h" in
    *[!0-9A-Za-z.:-]*)
      echo "ADMIN_TLS_SELF_SIGNED_HOSTS: valore non valido '$h'" >&2
      exit 1
      ;;
  esac
  case "$h" in
    *:* | *[!0-9.]*) [ "${h#*:}" != "$h" ] && entry="IP:$h" || entry="DNS:$h" ;;
    *) entry="IP:$h" ;;
  esac
  san="${san:+$san,}$entry"
  [ -n "$cn" ] || cn=$h
done
IFS=$old_ifs
if [ -z "$san" ]; then
  echo 'ADMIN_TLS_SELF_SIGNED_HOSTS: nessun host valido' >&2
  exit 1
fi

if [ ! -s "$dir/key.pem" ] || [ ! -s "$dir/cert.pem" ] \
  || [ "$(cat "$dir/san" 2>/dev/null || true)" != "$san" ] \
  || ! openssl x509 -checkend 2592000 -noout -in "$dir/cert.pem" >/dev/null 2>&1; then
  umask 077
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 \
    -subj "/CN=$cn" \
    -addext "subjectAltName=$san" \
    -addext 'basicConstraints=critical,CA:FALSE' \
    -addext 'keyUsage=critical,digitalSignature' \
    -addext 'extendedKeyUsage=serverAuth' \
    -keyout "$dir/key.pem.new" -out "$dir/cert.pem.new" 2>/dev/null
  mv "$dir/key.pem.new" "$dir/key.pem"
  mv "$dir/cert.pem.new" "$dir/cert.pem"
  printf '%s' "$san" > "$dir/san"
  echo "console: certificato autofirmato generato per $san"
fi
# Impronta nel log: si confronta con quella mostrata dal browser prima di accettare.
echo "console: https con certificato autofirmato ($san), $(openssl x509 -noout -fingerprint -sha256 -in "$dir/cert.pem")"

cat > "$out" <<EOF
listen 8080 ssl;
ssl_certificate $dir/cert.pem;
ssl_certificate_key $dir/key.pem;
ssl_protocols TLSv1.2 TLSv1.3;
ssl_session_tickets off;
# http in chiaro sulla porta TLS: redirect a https.
error_page 497 =301 https://\$http_host\$request_uri;
EOF
