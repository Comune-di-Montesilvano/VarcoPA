import { existsSync } from 'node:fs';
import { KID_PATTERN } from '../crypto/key-id.js';
import { cidrBlockList, parseCidr } from '../http/client-ip.js';

export type Role = 'public' | 'private' | 'admin';

export interface BootstrapConfig {
  nodeEnv: 'development' | 'test' | 'production';
  ports: { public: number; private: number | null; admin: number }; // private null = stessa porta di public
  encryption: { keys: Map<string, Buffer>; activeKid: string };
  sessionKey: Buffer;
  adminOrigin: string;
  trustedProxyCidrs: string[];
  privateAllowedCidrs: string[];
  egressInternalAllow: string[];
  databaseUrl: string;
  redisUrl: string;
  ldap: {
    url: string;
    mock: boolean;
    /** null = nessun account di servizio: bind come <utente>@userDomain. */
    bindDn: string | null;
    bindPassword: string | null;
    baseDn: string;
    /** Suffisso UPN per il bind come utente; null con l'account di servizio. */
    userDomain: string | null;
    /** Chiave = DN completo del gruppo, oppure solo il nome (CN) se senza "=". */
    groupRoles: Record<string, 'admin' | 'viewer'>;
    caFile: string | null;
  };
}

export class BootstrapConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BootstrapConfigError';
  }
}

const KEY_BYTES = 32;
const SESSION_KEY_MIN_BYTES = 48;

function fail(message: string): never {
  throw new BootstrapConfigError(message);
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) fail(`Variabile d'ambiente obbligatoria mancante: ${name}`);
  return v;
}

function decodeBase64(name: string, value: string): Buffer {
  const v = value.trim();
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) fail(`${name}: valore non in formato base64`);
  return Buffer.from(v, 'base64');
}

/**
 * Placeholder esatti di .env.example e dei default dell'override di sviluppo:
 * in production non devono mai arrivare in uso.
 */
const EXAMPLE_PLACEHOLDERS: ReadonlySet<string> = new Set([
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  'A'.repeat(76),
]);

/** Chiave segnaposto: valore di esempio o un solo byte ripetuto (es. tutti zero). */
function isPlaceholderKey(encoded: string, key: Buffer): boolean {
  return EXAMPLE_PLACEHOLDERS.has(encoded.trim()) || key.every((b) => b === key[0]);
}

function list(env: NodeJS.ProcessEnv, name: string, sep = ','): string[] {
  return (env[name] ?? '')
    .split(sep)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parsePort(env: NodeJS.ProcessEnv, name: string, fallback: number): number;
function parsePort(env: NodeJS.ProcessEnv, name: string, fallback: null): number | null;
function parsePort(env: NodeJS.ProcessEnv, name: string, fallback: number | null): number | null {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) fail(`${name}: porta non valida "${raw}"`);
  const n = Number(raw);
  if (n < 1 || n > 65535) fail(`${name}: porta fuori intervallo (1-65535): ${n}`);
  return n;
}

/**
 * Stesso parser e stessa BlockList usati a runtime (client-ip.ts): un valore
 * accettato qui non puo' far fallire ogni richiesta dopo l'avvio.
 * `rejectCatchAll`: prefisso /0 rifiutato (fidarsi di tutti = XFF falsificabile).
 */
function cidrList(env: NodeJS.ProcessEnv, name: string, rejectCatchAll = false): string[] {
  const items = list(env, name);
  for (const c of items) {
    let prefix: number;
    try {
      prefix = parseCidr(c).prefix;
      cidrBlockList([c]);
    } catch {
      fail(`${name}: CIDR non valido "${c}"`);
    }
    if (rejectCatchAll && prefix === 0) fail(`${name}: "${c}" ammette qualunque indirizzo (prefisso /0), non consentito`);
  }
  return items;
}

/** Password Postgres di .env.example: in production mai in uso. */
const EXAMPLE_DB_PASSWORDS: ReadonlySet<string> = new Set(['varcopa_dev_password']);

function databaseUrl(env: NodeJS.ProcessEnv, isProd: boolean): string {
  const url = required(env, 'DATABASE_URL');
  if (isProd) {
    let password = '';
    try {
      password = decodeURIComponent(new URL(url).password);
    } catch {
      // URL non analizzabile: lo segnala il driver alla connessione (il valore non va nei log).
    }
    if (EXAMPLE_DB_PASSWORDS.has(password)) {
      fail('DATABASE_URL: password Postgres di esempio non ammessa in production (openssl rand -hex 24)');
    }
  }
  return url;
}

function parseEncryption(env: NodeJS.ProcessEnv, isProd: boolean): BootstrapConfig['encryption'] {
  const raw = required(env, 'APP_ENCRYPTION_KEYS');
  const keys = new Map<string, Buffer>();
  // Nessun messaggio riporta kid o valori: con una voce invertita (`<chiave>:kid`)
  // il "kid" sarebbe la chiave master. Le voci si identificano per posizione.
  const entries = raw.split(',').map((s) => s.trim()).filter(Boolean);
  entries.forEach((entry, i) => {
    const where = `APP_ENCRYPTION_KEYS: voce ${i + 1}`;
    const idx = entry.indexOf(':');
    if (idx <= 0) fail(`${where} non valida (atteso kid:base64)`);
    const kid = entry.slice(0, idx).trim();
    if (!KID_PATTERN.test(kid)) fail(`${where}: kid non valido (ammessi A-Z a-z 0-9 . _ -, max 64; atteso kid:base64)`);
    if (keys.has(kid)) fail(`${where}: kid duplicato`);
    const encoded = entry.slice(idx + 1);
    const key = decodeBase64(where, encoded);
    if (key.length !== KEY_BYTES) fail(`${where}: la chiave deve essere di ${KEY_BYTES} byte (trovati ${key.length})`);
    if (isProd && isPlaceholderKey(encoded, key)) fail(`${where}: chiave segnaposto non ammessa in production (openssl rand -base64 32)`);
    keys.set(kid, key);
  });
  if (keys.size === 0) fail('APP_ENCRYPTION_KEYS: nessuna chiave definita');
  const activeKid = required(env, 'APP_ENCRYPTION_ACTIVE_KID');
  if (!keys.has(activeKid)) fail("APP_ENCRYPTION_ACTIVE_KID: il kid indicato non e' presente in APP_ENCRYPTION_KEYS");
  return { keys, activeKid };
}

function parseGroupRoles(env: NodeJS.ProcessEnv): Record<string, 'admin' | 'viewer'> {
  const out: Record<string, 'admin' | 'viewer'> = {};
  for (const entry of list(env, 'LDAP_GROUP_ROLES', ';')) {
    // I DN contengono "=": il ruolo e' dopo l'ultimo "=".
    const idx = entry.lastIndexOf('=');
    const dn = idx > 0 ? entry.slice(0, idx).trim() : '';
    const role = idx > 0 ? entry.slice(idx + 1).trim() : '';
    if (!dn || (role !== 'admin' && role !== 'viewer')) {
      fail(`LDAP_GROUP_ROLES: voce non valida "${entry}" (atteso DN=admin|viewer)`);
    }
    out[dn] = role;
  }
  const admin = env['LDAP_ADMIN_GROUP']?.trim();
  const viewer = env['LDAP_VIEWER_GROUP']?.trim();
  if (admin && viewer && admin.toLowerCase() === viewer.toLowerCase()) {
    fail('LDAP_VIEWER_GROUP: deve essere diverso da LDAP_ADMIN_GROUP');
  }
  if (viewer) out[viewer] = 'viewer';
  if (admin) out[admin] = 'admin';
  return out;
}

const DOMAIN_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/**
 * Account di servizio (LDAP_BIND_DN + LDAP_BIND_PASSWORD, entrambi o nessuno)
 * oppure bind come utente con UPN <utente>@<dominio>: dominio da
 * LDAP_USER_DOMAIN o dai DC di LDAP_BASE_DN.
 */
function ldapBind(env: NodeJS.ProcessEnv, baseDn: string): { bindDn: string | null; bindPassword: string | null; userDomain: string | null } {
  const bindDn = env['LDAP_BIND_DN']?.trim() || null;
  const bindPassword = env['LDAP_BIND_PASSWORD']?.trim() ? (env['LDAP_BIND_PASSWORD'] as string) : null;
  if (bindDn && !bindPassword) fail("Variabile d'ambiente obbligatoria mancante: LDAP_BIND_PASSWORD (richiesta con LDAP_BIND_DN)");
  if (!bindDn && bindPassword) fail('LDAP_BIND_PASSWORD impostata senza LDAP_BIND_DN');
  if (bindDn) return { bindDn, bindPassword, userDomain: null };
  const explicit = env['LDAP_USER_DOMAIN']?.trim().toLowerCase();
  const fromBase = baseDn
    .split(',')
    .map((rdn) => rdn.trim().split('='))
    .filter(([k, v]) => k?.trim().toLowerCase() === 'dc' && v)
    .map(([, v]) => (v as string).trim().toLowerCase())
    .join('.');
  const userDomain = explicit || fromBase;
  if (!userDomain) fail('LDAP_USER_DOMAIN: obbligatoria senza LDAP_BIND_DN se LDAP_BASE_DN non contiene DC=');
  if (!DOMAIN_PATTERN.test(userDomain)) fail(`LDAP_USER_DOMAIN: dominio non valido "${userDomain}"`);
  return { bindDn: null, bindPassword: null, userDomain };
}

/** CA dell'LDAP nel volume ldap_ca del compose di produzione. */
export const DEFAULT_LDAP_CA_FILE = '/run/varcopa/ldap-ca/ca.pem';

/**
 * LDAP_CA_FILE impostata: quel file (se manca, l'avvio fallisce). Non
 * impostata: ca.pem del volume se presente, altrimenti CA di sistema. Il
 * certificato del server LDAP e' verificato in ogni caso.
 */
function ldapCaFile(env: NodeJS.ProcessEnv, fileExists: (path: string) => boolean): string | null {
  const explicit = env['LDAP_CA_FILE']?.trim();
  if (explicit) return explicit;
  return fileExists(DEFAULT_LDAP_CA_FILE) ? DEFAULT_LDAP_CA_FILE : null;
}

export function loadBootstrapConfig(
  env: NodeJS.ProcessEnv,
  deps: { fileExists?: (path: string) => boolean } = {},
): BootstrapConfig {
  const nodeEnv = env['NODE_ENV']?.trim();
  if (!nodeEnv) fail('Variabile d\'ambiente obbligatoria mancante: NODE_ENV (development|test|production)');
  if (nodeEnv !== 'development' && nodeEnv !== 'test' && nodeEnv !== 'production') {
    fail(`NODE_ENV non valido: "${nodeEnv}" (atteso development|test|production)`);
  }
  const isProd = nodeEnv === 'production';

  const ports = {
    public: parsePort(env, 'PUBLIC_PORT', 8080),
    private: parsePort(env, 'PRIVATE_PORT', null),
    admin: parsePort(env, 'ADMIN_PORT', 8081),
  };
  if (ports.private !== null && ports.private === ports.public) {
    fail('PRIVATE_PORT non puo\' coincidere con PUBLIC_PORT (lasciarla vuota per usare la stessa porta)');
  }
  if (ports.admin === ports.public || ports.admin === ports.private) {
    fail('ADMIN_PORT deve essere diversa da PUBLIC_PORT e PRIVATE_PORT');
  }

  const encryption = parseEncryption(env, isProd);

  const sessionKeyRaw = required(env, 'ADMIN_SESSION_KEY');
  const sessionKey = decodeBase64('ADMIN_SESSION_KEY', sessionKeyRaw);
  if (sessionKey.length < SESSION_KEY_MIN_BYTES) {
    fail(`ADMIN_SESSION_KEY: servono almeno ${SESSION_KEY_MIN_BYTES} byte (trovati ${sessionKey.length})`);
  }
  if (isProd && isPlaceholderKey(sessionKeyRaw, sessionKey)) {
    fail('ADMIN_SESSION_KEY: chiave segnaposto non ammessa in production (openssl rand -base64 48)');
  }

  const adminOrigin = required(env, 'ADMIN_ORIGIN');
  try {
    const u = new URL(adminOrigin);
    if (u.origin !== adminOrigin) fail('ADMIN_ORIGIN: deve essere un origin (schema://host[:porta]) senza path');
    // Il cookie di sessione e' Secure: in production la console va servita in HTTPS.
    if (isProd && u.protocol !== 'https:') fail('In production ADMIN_ORIGIN deve usare https://');
  } catch (e) {
    if (e instanceof BootstrapConfigError) throw e;
    fail(`ADMIN_ORIGIN: URL non valido "${adminOrigin}"`);
  }

  const ldapHost = required(env, 'LDAP_HOST');
  const mock = ldapHost === 'mock';
  if (isProd && mock) fail('In production LDAP_HOST=mock non e\' consentito');
  if (!mock && !/^ldaps?:\/\//.test(ldapHost)) fail('LDAP_HOST: atteso mock oppure URL ldaps://host:porta');
  if (isProd && !ldapHost.startsWith('ldaps://')) fail('In production LDAP_HOST deve usare ldaps:// (TLS obbligatorio)');
  const ldapBaseDn = mock ? (env['LDAP_BASE_DN']?.trim() ?? '') : required(env, 'LDAP_BASE_DN');
  const ldapAccess = mock
    ? { bindDn: null, bindPassword: null, baseDn: ldapBaseDn, userDomain: null }
    : { ...ldapBind(env, ldapBaseDn), baseDn: ldapBaseDn };

  return {
    nodeEnv,
    ports,
    encryption,
    sessionKey,
    adminOrigin,
    trustedProxyCidrs: cidrList(env, 'TRUSTED_PROXY_CIDRS', true),
    privateAllowedCidrs: cidrList(env, 'PRIVATE_ALLOWED_CIDRS'),
    egressInternalAllow: cidrList(env, 'EGRESS_INTERNAL_ALLOW'),
    databaseUrl: databaseUrl(env, isProd),
    redisUrl: required(env, 'REDIS_URL'),
    ldap: {
      url: ldapHost,
      mock,
      ...ldapAccess,
      groupRoles: parseGroupRoles(env),
      caFile: ldapCaFile(env, deps.fileExists ?? existsSync),
    },
  };
}
