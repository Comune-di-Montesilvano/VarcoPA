// Indirizzi dello stack sotto test (rete del progetto compose varcopa-e2e, vedi run.sh).
// Tutto passa dal proxy TLS di prova (`edge`), come in produzione dal proxy esterno;
// i *_DIRECT_URL (http, senza proxy) servono solo ai controlli di isolamento delle superfici.

/** Listener pubblico dietro il proxy (https://api.e2e.test -> backend:8080). */
export const API_URL = 'https://api.e2e.test';
/** Console admin dietro il proxy (https://admin.e2e.test -> frontend-admin:8080). */
export const ADMIN_URL = 'https://admin.e2e.test';
/** Listener pubblico del backend sulla rete interna, senza proxy. */
export const PUBLIC_DIRECT_URL = 'http://backend:8080';
/** nginx di frontend-admin sulla rete interna, senza proxy. */
export const ADMIN_DIRECT_URL = 'http://frontend-admin:8080';
/** Mock MIUR, raggiunto dal worker (unica voce di EGRESS_INTERNAL_ALLOW). */
export const MIUR_MOCK = 'https://miur.e2e.test';

/** Origine ammessa delle chiavi dei test: pagina servita da Playwright (route intercettata). */
export const SITE = 'https://sito.e2e.test';
/** Origine mai ammessa. */
export const OTHER_SITE = 'https://altro-sito.e2e.test';

/** Righe valide dei file del mock (miur-full: 25 record, 1 senza codice; miur-ridotto: 13 record). */
export const FULL_ROWS = 24;
export const REDUCED_ROWS = 12;

export type E2eUser = 'e2e-admin' | 'e2e-viewer';

/** Password random generate da run.sh e caricate nella LDAP di prova. */
export function passwordOf(user: E2eUser): string {
  const name = user === 'e2e-admin' ? 'E2E_ADMIN_PASSWORD' : 'E2E_VIEWER_PASSWORD';
  const value = process.env[name];
  if (!value) throw new Error(`${name} non impostata: lanciare la suite con bash e2e/run.sh`);
  return value;
}

/** Suffisso unico per i dati creati da un test (lo stack e' condiviso tra i test). */
export function uniq(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}
