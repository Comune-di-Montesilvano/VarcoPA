# syntax=docker/dockerfile:1
# Server LDAP di prova (OpenLDAP 2.6 di Alpine) per la suite e2e: solo ldaps://
# verso la rete dello stack, certificato della CA di test generato da e2e/run.sh
# (montato in /certs), password random passate dall'ambiente. Mai in produzione.
FROM alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
RUN apk add --no-cache openldap openldap-back-mdb openldap-overlay-memberof openldap-clients
COPY --chmod=644 slapd.conf.template bootstrap.ldif.template /etc/openldap/e2e/
COPY --chmod=755 entrypoint.sh /usr/local/bin/e2e-ldap-entrypoint
EXPOSE 636
ENTRYPOINT ["/usr/local/bin/e2e-ldap-entrypoint"]
