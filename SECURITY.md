# Security Policy

## Segnalazione di una vulnerabilità

Se scopri una vulnerabilità di sicurezza in VarcoPA, **non aprire una issue pubblica**.

Segnala privatamente con **Report a vulnerability** nella tab [Security](https://github.com/Comune-di-Montesilvano/VarcoPA/security/advisories/new) (segnalazione privata di GitHub), visibile solo ai maintainer finché non viene risolta e pubblicata.

In alternativa, contatta l'amministrazione del Comune di Montesilvano tramite i canali istituzionali indicati su [comune.montesilvano.pe.it](https://www.comune.montesilvano.pe.it).

Particolarmente gradite le segnalazioni su: route private o admin raggiungibili dal listener pubblico (anche con varianti di path o di metodo), segreti leggibili in chiaro da database, log, backup o console, aggiramento del controllo delle chiavi pubbliche in modalità obbligatoria, chiamate in uscita dei connettori verso destinazioni interne non ammesse.

## Versioni supportate

Solo l'ultima versione taggata (`vX.Y.Z`) riceve fix di sicurezza. Nessun supporto a versioni precedenti.

## Cosa aspettarsi

- Conferma di ricezione entro qualche giorno lavorativo.
- Nessun bug bounty: il progetto è software libero per la PA, non un prodotto commerciale.
- Le immagini pubblicate (`ghcr.io/comune-di-montesilvano/varcopa-backend`, `varcopa-frontend-admin`) sono firmate (cosign keyless) e hanno provenance SLSA e SBOM attestati: `scripts/verify-images.sh <tag>` li verifica prima del deploy.
- Le vulnerabilità nelle dipendenze sono già monitorate automaticamente (Dependabot security updates, `pnpm audit` e Trivy sui sorgenti a ogni PR, sulle immagini prima di ogni merge, su entrambi ogni giorno, autofix delle correzioni disponibili; risultati nella tab [Security](https://github.com/Comune-di-Montesilvano/VarcoPA/security)).
