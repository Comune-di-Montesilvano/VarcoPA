import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import type { StartupLogLine } from '../../http/trusted-proxy-report.js';

/**
 * Avviso all'avvio con LDAP in chiaro (ldap://, AD senza LDAPS): username e
 * password degli admin passano sulla rete senza cifratura a ogni login.
 */
export function ldapReport(ldap: Pick<BootstrapConfig['ldap'], 'url' | 'mock'>): StartupLogLine[] {
  if (ldap.mock || !ldap.url.startsWith('ldap://')) return [];
  return [
    {
      level: 'warn',
      message:
        '*** ATTENZIONE LDAP in chiaro (LDAP_HOST=ldap://): username e password degli admin passano sulla rete senza cifratura a ogni login. ' +
        'Usare ldaps:// appena il controller di dominio ha un certificato. ***',
    },
  ];
}
