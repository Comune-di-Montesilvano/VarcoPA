#!/bin/sh
# Console in https con certificato autofirmato (ADMIN_SELF_SIGNED_TLS=true),
# per l'uso senza un proxy TLS davanti (es. test su IP). Il certificato non
# nomina host: il browser avvisa comunque, si accetta una volta. Chiave e
# certificato nel volume /var/lib/varcopa-admin-tls, riusati ai riavvii e
# rigenerati a 30 giorni dalla scadenza. Altrimenti http sulla 8080 (dietro un
# proxy TLS). La configurazione del listener va in /tmp (filesystem read-only).
set -eu
dir=/var/lib/varcopa-admin-tls
out=/tmp/runtime-config/listen.conf
mkdir -p /tmp/runtime-config

if [ "${ADMIN_SELF_SIGNED_TLS:-}" != true ]; then
  echo 'listen 8080;' > "$out"
  exit 0
fi

if [ ! -s "$dir/key.pem" ] || [ ! -s "$dir/cert.pem" ] \
  || ! openssl x509 -checkend 2592000 -noout -in "$dir/cert.pem" >/dev/null 2>&1; then
  umask 077
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 \
    -subj '/CN=varcopa-console' \
    -addext 'basicConstraints=critical,CA:FALSE' \
    -addext 'keyUsage=critical,digitalSignature' \
    -addext 'extendedKeyUsage=serverAuth' \
    -keyout "$dir/key.pem.new" -out "$dir/cert.pem.new" 2>/dev/null
  mv "$dir/key.pem.new" "$dir/key.pem"
  mv "$dir/cert.pem.new" "$dir/cert.pem"
  echo 'console: certificato autofirmato generato'
fi
echo "console: https con certificato autofirmato, $(openssl x509 -noout -fingerprint -sha256 -in "$dir/cert.pem")"

cat > "$out" <<EOF
listen 8080 ssl;
ssl_certificate $dir/cert.pem;
ssl_certificate_key $dir/key.pem;
ssl_protocols TLSv1.2 TLSv1.3;
ssl_session_tickets off;
# http in chiaro sulla porta TLS: redirect a https.
error_page 497 =301 https://\$http_host\$request_uri;
EOF
