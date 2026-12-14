import { readFileSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import ldapjs from 'ldapjs';
import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import { timingSafeEqualStr } from '../../crypto/hmac.js';
import type { AdminPrincipal, AdminRole } from './admin-principal.js';

type LdapConfig = BootstrapConfig['ldap'];

/** Sottoinsieme del client ldapjs usato (sostituibile nei test). */
export interface LdapClientLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  bind(dn: string, password: string, callback: (err: Error | null) => void): void;
  search(
    base: string,
    options: ldapjs.SearchOptions,
    callback: (err: Error | null, res: NodeJS.EventEmitter) => void,
  ): void;
  destroy(err?: unknown): void;
}

export interface LdapServiceDeps {
  createClient?: (options: ldapjs.ClientOptions) => LdapClientLike;
  readFile?: (path: string) => Buffer;
}

/** LDAP non raggiungibile o mal configurato: non e' un esito sulle credenziali. */
export class LdapUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LdapUnavailableError';
  }
}

const OP_TIMEOUT_MS = 5000;
const TOTAL_TIMEOUT_MS = 10_000;
const MAX_USERNAME = 256;
const MAX_PASSWORD = 1024;
/**
 * Solo eventi di connessione. Mai 'resultError': ldapjs 3 lo emette per ogni
 * risultato LDAP di errore (anche 49 InvalidCredentials e 4 sizeLimitExceeded)
 * prima della callback, e trasformerebbe una password errata in "LDAP giu'".
 */
const CLIENT_ERROR_EVENTS = ['error', 'connectError', 'setupError', 'connectTimeout', 'timeout'];
/** Attributi con il nome canonico dell'utente (AD, poi LDAP standard). */
const CANONICAL_ATTRIBUTES = ['sAMAccountName', 'uid'];

/** Credenziali simulate (solo LDAP_HOST=mock, mai in production). */
const MOCK_USERS: readonly { username: string; password: string; role: AdminRole }[] = [
  { username: 'admin', password: 'admin', role: 'admin' },
  { username: 'viewer', password: 'viewer', role: 'viewer' },
];

/**
 * Filtri come oggetti ldapjs, mai stringhe: ogni valore va sul filo come
 * octet string a se', quindi nessun input puo' alterare la struttura del
 * filtro. `(|(sAMAccountName=<u>)(userPrincipalName=<u>)(uid=<u>))`: AD e LDAP
 * standard.
 */
export function userLookupFilter(username: string): ldapjs.OrFilter {
  return new ldapjs.OrFilter({
    filters: ['sAMAccountName', 'userPrincipalName', 'uid'].map(
      (attribute) => new ldapjs.EqualityFilter({ attribute, value: username }),
    ),
  });
}

/** DN confrontabile: senza spazi attorno ai separatori, minuscolo. */
export function normalizeDn(dn: string): string {
  return dn
    .split(',')
    .map((rdn) =>
      rdn
        .split('=')
        .map((s) => s.trim())
        .join('='),
    )
    .join(',')
    .toLowerCase();
}

/** Primo RDN del DN, solo se CN: valore senza escape, minuscolo (null altrimenti). */
export function groupCn(dn: string): string | null {
  let value = '';
  let i = dn.indexOf('=');
  if (i < 0 || dn.slice(0, i).trim().toLowerCase() !== 'cn') return null;
  for (i += 1; i < dn.length; i++) {
    const c = dn[i] as string;
    if (c === '\\' && i + 1 < dn.length) value += dn[++i];
    else if (c === ',' || c === '+') break;
    else value += c;
  }
  return value.trim().toLowerCase();
}

/**
 * Username ammesso nel bind come utente (UPN costruito dall'input): solo
 * caratteri di sAMAccountName senza separatori di UPN/DN/filtro.
 */
const USER_BIND_USERNAME = /^[A-Za-z0-9._-]{1,64}$/;

const isInvalidCredentials = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && ((err as { code?: unknown }).code === 49 || (err as { name?: unknown }).name === 'InvalidCredentialsError');

interface UserEntry {
  dn: string;
  memberOf: string[];
  /** Nome canonico dalla directory (sAMAccountName o uid), se presente. */
  canonical: string | null;
}

/** Voce di ricerca ldapjs 3 (`pojo`) o 2 (`object`): DN, memberOf, nome canonico. */
function toUserEntry(entry: unknown): UserEntry | null {
  const raw = entry as {
    pojo?: { objectName?: unknown; attributes?: { type: string; values: unknown[] }[] };
    objectName?: unknown;
    object?: Record<string, unknown>;
  };
  const dn = raw.pojo?.objectName ?? raw.objectName ?? raw.object?.['dn'];
  if (typeof dn !== 'string' || dn === '') return null;
  // Nomi di attributo senza maiuscole: i server li restituiscono con case diversi.
  const attrs = new Map<string, string[]>();
  const put = (type: string, values: unknown) => {
    const list = (Array.isArray(values) ? values : values === undefined ? [] : [values]).filter((v): v is string => typeof v === 'string');
    attrs.set(type.toLowerCase(), [...(attrs.get(type.toLowerCase()) ?? []), ...list]);
  };
  if (raw.pojo?.attributes) for (const a of raw.pojo.attributes) put(a.type, a.values);
  else if (raw.object) for (const [k, v] of Object.entries(raw.object)) put(k, v);
  const canonical = CANONICAL_ATTRIBUTES.map((a) => attrs.get(a.toLowerCase())?.[0]).find((v) => v !== undefined && v.trim() !== '');
  return { dn, memberOf: attrs.get('memberof') ?? [], canonical: canonical?.trim() ?? null };
}

/**
 * Login admin su LDAP/AD (spec §5.4.6). Account di servizio → ricerca
 * dell'utente per filtro → bind con il DN trovato (mai costruito dall'input) →
 * ruolo da memberOf ∩ groupRoles (admin prevale). null per credenziali errate,
 * utente ignoto o senza gruppo mappato; LdapUnavailableError se LDAP non
 * risponde. Password vuota rifiutata prima di qualunque bind (un bind con
 * password vuota e' anonimo e "riuscirebbe").
 */
export class LdapService {
  private readonly logger = new Logger('LdapService');
  private readonly createClient: (options: ldapjs.ClientOptions) => LdapClientLike;
  private readonly tlsOptions: { ca?: Buffer; rejectUnauthorized: true } | undefined;
  private readonly groupRoles: Map<string, AdminRole>;
  private readonly groupNameRoles: Map<string, AdminRole>;

  constructor(
    private readonly cfg: LdapConfig,
    deps: LdapServiceDeps = {},
  ) {
    this.createClient = deps.createClient ?? ((o) => ldapjs.createClient(o) as unknown as LdapClientLike);
    // CA letta all'avvio: un file mancante blocca l'avvio, non il primo login.
    // Nessuna opzione per disattivare la verifica del certificato.
    if (!cfg.mock && cfg.url.startsWith('ldaps://')) {
      this.tlsOptions = cfg.caFile
        ? { ca: (deps.readFile ?? ((path: string) => readFileSync(path)))(cfg.caFile), rejectUnauthorized: true }
        : { rejectUnauthorized: true };
    }
    const entries = Object.entries(cfg.groupRoles);
    this.groupRoles = new Map(entries.filter(([k]) => k.includes('=')).map(([dn, role]) => [normalizeDn(dn), role]));
    this.groupNameRoles = new Map(entries.filter(([k]) => !k.includes('=')).map(([name, role]) => [name.trim().toLowerCase(), role]));
  }

  async authenticate(username: string, password: string): Promise<AdminPrincipal | null> {
    if (typeof username !== 'string' || typeof password !== 'string') return null;
    if (username === '' || password === '' || username.length > MAX_USERNAME || password.length > MAX_PASSWORD) return null;
    if (this.cfg.mock) return this.mockAuthenticate(username, password);
    if (this.cfg.bindDn === null) return this.authenticateAsUser(username, password);
    const { bindDn, bindPassword } = this.cfg;
    return this.withClient(async (client) => {
      try {
        await bind(client, bindDn, bindPassword ?? '');
      } catch (err) {
        throw new LdapUnavailableError(`bind dell'account di servizio fallito: ${describe(err)}`);
      }
      let found: { entries: UserEntry[]; truncated: boolean };
      try {
        found = await search(client, this.cfg.baseDn, userLookupFilter(username));
      } catch (err) {
        throw new LdapUnavailableError(`ricerca utente fallita: ${describe(err)}`);
      }
      // Nessuna voce o piu' voci (ambiguo): nessun bind utente.
      const [entry] = found.entries;
      if (found.truncated || found.entries.length !== 1 || !entry) return null;
      try {
        await bind(client, entry.dn, password);
      } catch (err) {
        if (isInvalidCredentials(err)) return null;
        throw new LdapUnavailableError(`bind utente fallito: ${describe(err)}`);
      }
      return this.principalOf(entry, username);
    });
  }

  /**
   * Senza account di servizio: bind con UPN <utente>@<dominio> (username
   * validato, nessun metacarattere), poi ricerca della propria voce con le
   * credenziali dell'utente per memberOf e nome canonico.
   */
  private authenticateAsUser(username: string, password: string): Promise<AdminPrincipal | null> {
    const name = username.trim().toLowerCase();
    if (!USER_BIND_USERNAME.test(name)) return Promise.resolve(null);
    const upn = `${name}@${this.cfg.userDomain ?? ''}`;
    return this.withClient(async (client) => {
      try {
        await bind(client, upn, password);
      } catch (err) {
        if (isInvalidCredentials(err)) return null;
        throw new LdapUnavailableError(`bind utente fallito: ${describe(err)}`);
      }
      let found: { entries: UserEntry[]; truncated: boolean };
      try {
        found = await search(client, this.cfg.baseDn, userLookupFilter(name));
      } catch (err) {
        throw new LdapUnavailableError(`ricerca utente fallita: ${describe(err)}`);
      }
      const [entry] = found.entries;
      if (found.truncated || found.entries.length !== 1 || !entry) return null;
      return this.principalOf(entry, name);
    });
  }

  private principalOf(entry: UserEntry, username: string): AdminPrincipal | null {
    const role = this.roleOf(entry.memberOf);
    if (role === null) {
      this.logger.warn('login LDAP riuscito ma utente senza gruppo mappato (LDAP_ADMIN_GROUP, LDAP_VIEWER_GROUP, LDAP_GROUP_ROLES)');
      return null;
    }
    // Identita' dalla directory, non l'input (MARIO, mario, mario@comune.it → mario).
    if (entry.canonical === null) {
      this.logger.warn('utente LDAP senza sAMAccountName/uid: si usa lo username digitato (minuscolo)');
      return { username: username.trim().toLowerCase(), role };
    }
    return { username: entry.canonical, role };
  }

  private roleOf(memberOf: string[]): AdminRole | null {
    const roles = new Set(
      memberOf
        .flatMap((dn) => {
          const cn = groupCn(dn);
          return [this.groupRoles.get(normalizeDn(dn)), cn === null ? undefined : this.groupNameRoles.get(cn)];
        })
        .filter((r) => r !== undefined),
    );
    if (roles.has('admin')) return 'admin';
    if (roles.has('viewer')) return 'viewer';
    return null;
  }

  private mockAuthenticate(username: string, password: string): AdminPrincipal | null {
    let found: AdminPrincipal | null = null;
    // Confronto a tempo costante su tutte le voci.
    for (const u of MOCK_USERS) {
      const ok = timingSafeEqualStr(username, u.username) && timingSafeEqualStr(password, u.password);
      if (ok) found = { username: u.username, role: u.role };
    }
    return found;
  }

  /** Client nuovo per login; errori di connessione e timeout → LdapUnavailableError; chiuso sempre. */
  private async withClient<T>(run: (client: LdapClientLike) => Promise<T>): Promise<T> {
    const client = this.createClient({
      url: this.cfg.url,
      ...(this.tlsOptions ? { tlsOptions: this.tlsOptions } : {}),
      timeout: OP_TIMEOUT_MS,
      connectTimeout: OP_TIMEOUT_MS,
      reconnect: false,
    });
    let timer: NodeJS.Timeout | undefined;
    const failed = new Promise<never>((_ok, reject) => {
      for (const ev of CLIENT_ERROR_EVENTS) {
        client.on(ev, (err: unknown) => reject(new LdapUnavailableError(`connessione LDAP: ${describe(err)}`)));
      }
      timer = setTimeout(() => reject(new LdapUnavailableError('LDAP: tempo scaduto')), TOTAL_TIMEOUT_MS);
    });
    failed.catch(() => undefined);
    try {
      return await Promise.race([run(client), failed]);
    } finally {
      clearTimeout(timer);
      try {
        client.destroy();
      } catch {
        // gia' chiuso
      }
    }
  }
}

/** Messaggio dell'errore LDAP senza dati di input (mai password). */
function describe(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return typeof err === 'string' ? err : 'errore sconosciuto';
}

function bind(client: LdapClientLike, dn: string, password: string): Promise<void> {
  return new Promise((resolve, reject) => client.bind(dn, password, (err) => (err ? reject(err) : resolve())));
}

/** Voci trovate; truncated = sizeLimit superato (piu' voci del previsto). */
function search(client: LdapClientLike, base: string, filter: ldapjs.Filter): Promise<{ entries: UserEntry[]; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    client.search(
      base,
      { scope: 'sub', filter, attributes: ['memberOf', ...CANONICAL_ATTRIBUTES], sizeLimit: 2 },
      (err, res) => {
        if (err) return reject(err);
        const entries: UserEntry[] = [];
        res.on('searchEntry', (e: unknown) => {
          const u = toUserEntry(e);
          if (u) entries.push(u);
        });
        res.on('error', (e: unknown) => {
          // sizeLimitExceeded (code 4): piu' di una voce, ambiguo.
          if ((e as { code?: unknown }).code === 4) resolve({ entries, truncated: true });
          else reject(e instanceof Error ? e : new Error(describe(e)));
        });
        res.on('end', () => resolve({ entries, truncated: false }));
      },
    );
  });
}
