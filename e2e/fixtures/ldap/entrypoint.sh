#!/bin/sh
# Avvio della LDAP di prova e2e: slapd.conf e directory dai template con le
# password dell'ambiente, slapd su ldaps:/// (rete) e ldap://127.0.0.1 (solo il
# caricamento iniziale, dentro il container), poi /tmp/ldap/ready (healthcheck).
set -eu

: "${LDAP_ROOT_PASSWORD:?}" "${LDAP_SVC_PASSWORD:?}" "${E2E_ADMIN_PASSWORD:?}" "${E2E_VIEWER_PASSWORD:?}"
for v in "$LDAP_ROOT_PASSWORD" "$LDAP_SVC_PASSWORD" "$E2E_ADMIN_PASSWORD" "$E2E_VIEWER_PASSWORD"; do
  case "$v" in
    *[!0-9a-f]*) echo "password non esadecimale (attese da e2e/run.sh)" >&2; exit 1 ;;
  esac
done

rm -rf /tmp/ldap
mkdir -p /tmp/ldap/db
sed "s/@ROOT_PASSWORD@/$LDAP_ROOT_PASSWORD/" /etc/openldap/e2e/slapd.conf.template > /tmp/ldap/slapd.conf
sed -e "s/@SVC_PASSWORD@/$LDAP_SVC_PASSWORD/" \
    -e "s/@ADMIN_PASSWORD@/$E2E_ADMIN_PASSWORD/" \
    -e "s/@VIEWER_PASSWORD@/$E2E_VIEWER_PASSWORD/" \
    /etc/openldap/e2e/bootstrap.ldif.template > /tmp/ldap/bootstrap.ldif

# -d 0: in primo piano, log su stderr minimi.
slapd -d 0 -f /tmp/ldap/slapd.conf -h "ldap://127.0.0.1:389/ ldaps:///" &
pid=$!
trap 'kill -TERM "$pid" 2>/dev/null' TERM INT

i=0
until ldapsearch -x -H ldap://127.0.0.1:389 -s base -b "" namingContexts >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -gt 60 ] || ! kill -0 "$pid" 2>/dev/null; then
    echo "slapd non avviato" >&2
    exit 1
  fi
  sleep 0.5
done
ldapadd -x -H ldap://127.0.0.1:389 -D "cn=root,dc=e2e,dc=test" -w "$LDAP_ROOT_PASSWORD" -f /tmp/ldap/bootstrap.ldif >/dev/null
rm -f /tmp/ldap/bootstrap.ldif
touch /tmp/ldap/ready
echo "LDAP e2e pronta (ldaps://ldap.e2e.test:636)"
wait "$pid"
