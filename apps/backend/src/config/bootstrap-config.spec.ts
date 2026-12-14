import { describe, it, expect } from 'vitest';
import { BootstrapConfigError, DEFAULT_LDAP_CA_FILE, loadBootstrapConfig } from './bootstrap-config.js';

// Byte diversi tra loro: in production una chiave di un solo byte ripetuto e' rifiutata.
const b64 = (n: number, seed = 7): string => Buffer.from(Array.from({ length: n }, (_, i) => (seed + i * 13) & 0xff)).toString('base64');
const repeated = (n: number, byte = 0): string => Buffer.alloc(n, byte).toString('base64');
// Placeholder esatti di .env.example (e default dell'override di sviluppo).
const EXAMPLE_ENCRYPTION_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const EXAMPLE_SESSION_KEY = 'A'.repeat(76);

const validEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  PUBLIC_PORT: '8080',
  PRIVATE_PORT: '8090',
  ADMIN_PORT: '8081',
  APP_ENCRYPTION_KEYS: `k1:${b64(32)},k2:${b64(32)}`,
  APP_ENCRYPTION_ACTIVE_KID: 'k1',
  ADMIN_SESSION_KEY: b64(48),
  ADMIN_ORIGIN: 'https://varcopa-admin.intranet',
  TRUSTED_PROXY_CIDRS: '10.0.0.0/8,fd00::/8',
  PRIVATE_ALLOWED_CIDRS: '192.168.0.0/16',
  EGRESS_INTERNAL_ALLOW: '10.20.0.0/16',
  DATABASE_URL: 'postgres://u:p@db:5432/x',
  REDIS_URL: 'redis://redis:6379',
  LDAP_HOST: 'ldaps://dc.local:636',
  LDAP_BIND_DN: 'CN=svc,DC=local',
  LDAP_BIND_PASSWORD: 'secret',
  LDAP_BASE_DN: 'DC=local',
  LDAP_GROUP_ROLES: 'CN=VarcoPA-Admin,OU=G,DC=local=admin;CN=VarcoPA-View,OU=G,DC=local=viewer',
};
const load = (over: NodeJS.ProcessEnv = {}) => loadBootstrapConfig({ ...validEnv, ...over });

describe('loadBootstrapConfig', () => {
  it('parsa una configurazione valida', () => {
    const c = load();
    expect(c.ports).toEqual({ public: 8080, private: 8090, admin: 8081 });
    expect(c.encryption.keys.get('k1')?.length).toBe(32);
    expect(c.encryption.activeKid).toBe('k1');
    expect(c.sessionKey.length).toBe(48);
    expect(c.trustedProxyCidrs).toEqual(['10.0.0.0/8', 'fd00::/8']);
    expect(c.ldap.mock).toBe(false);
    expect(c.ldap.caFile).toBeNull();
    expect(c.ldap.groupRoles).toEqual({
      'CN=VarcoPA-Admin,OU=G,DC=local': 'admin',
      'CN=VarcoPA-View,OU=G,DC=local': 'viewer',
    });
  });
  const badMsg = (over: NodeJS.ProcessEnv, fragment: string | RegExp): string => {
    let err: unknown;
    try {
      load(over);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BootstrapConfigError);
    expect((err as Error).message).toMatch(fragment);
    return `${(err as Error).message}\n${String((err as Error).stack)}`;
  };
  const bad = (over: NodeJS.ProcessEnv, fragment: string | RegExp): void => {
    badMsg(over, fragment);
  };

  it('rifiuta chiavi di cifratura non da 32 byte', () => bad({ APP_ENCRYPTION_KEYS: 'k1:' + b64(16) }, /APP_ENCRYPTION_KEYS.*32 byte/));
  it('rifiuta activeKid assente dal keyring', () => bad({ APP_ENCRYPTION_ACTIVE_KID: 'k9' }, /APP_ENCRYPTION_ACTIVE_KID.*non e' presente/));
  it('rifiuta ADMIN_SESSION_KEY sotto 48 byte', () => bad({ ADMIN_SESSION_KEY: b64(32) }, /ADMIN_SESSION_KEY.*48 byte/));
  it('in production rifiuta LDAP mock', () => bad({ NODE_ENV: 'production', LDAP_HOST: 'mock' }, /LDAP_HOST=mock/));
  it('in production accetta ldap:// in chiaro (AD senza LDAPS; avviso all\'avvio)', () =>
    expect(load({ NODE_ENV: 'production', LDAP_HOST: 'ldap://dc:389' }).ldap.url).toBe('ldap://dc:389'));
  describe('production: chiavi segnaposto e origin admin', () => {
    const prod = { NODE_ENV: 'production' };
    const noValueLeak = (over: NodeJS.ProcessEnv, name: RegExp, secret: string) => {
      const out = badMsg({ ...prod, ...over }, name);
      expect(out).not.toContain(secret);
    };
    it('configurazione valida accettata', () => expect(load(prod).nodeEnv).toBe('production'));
    it('rifiuta il placeholder di .env.example in APP_ENCRYPTION_KEYS', () =>
      noValueLeak({ APP_ENCRYPTION_KEYS: `dev1:${EXAMPLE_ENCRYPTION_KEY}`, APP_ENCRYPTION_ACTIVE_KID: 'dev1' }, /APP_ENCRYPTION_KEYS: voce 1/, EXAMPLE_ENCRYPTION_KEY));
    it('rifiuta una chiave di cifratura di un solo byte ripetuto (anche non la prima)', () => {
      const key = repeated(32, 0x5a);
      noValueLeak({ APP_ENCRYPTION_KEYS: `k1:${b64(32)},k2:${key}` }, /APP_ENCRYPTION_KEYS: voce 2/, key);
    });
    it('rifiuta il placeholder di .env.example in ADMIN_SESSION_KEY', () =>
      noValueLeak({ ADMIN_SESSION_KEY: EXAMPLE_SESSION_KEY }, /ADMIN_SESSION_KEY/, EXAMPLE_SESSION_KEY));
    it('rifiuta ADMIN_SESSION_KEY di un solo byte ripetuto', () => {
      const key = repeated(64, 0xff);
      noValueLeak({ ADMIN_SESSION_KEY: key }, /ADMIN_SESSION_KEY/, key);
    });
    it('fuori da production i placeholder restano ammessi (sviluppo)', () => {
      const c = load({ APP_ENCRYPTION_KEYS: `dev1:${EXAMPLE_ENCRYPTION_KEY}`, APP_ENCRYPTION_ACTIVE_KID: 'dev1', ADMIN_SESSION_KEY: EXAMPLE_SESSION_KEY, NODE_ENV: 'development' });
      expect(c.sessionKey.length).toBe(57);
    });
    it('rifiuta la password Postgres di .env.example in DATABASE_URL', () =>
      noValueLeak({ DATABASE_URL: 'postgres://varcopa:varcopa_dev_password@postgres:5432/varcopa_db' }, /DATABASE_URL.*esempio/, 'varcopa_dev_password'));
    it('fuori da production la password di esempio resta ammessa', () =>
      expect(load({ DATABASE_URL: 'postgres://varcopa:varcopa_dev_password@postgres:5432/varcopa_db' }).databaseUrl).toContain('@postgres'));
    it('rifiuta ADMIN_ORIGIN http:', () => bad({ ...prod, ADMIN_ORIGIN: 'http://varcopa-admin.intranet' }, /ADMIN_ORIGIN.*https/));
    it('fuori da production ADMIN_ORIGIN http: ammesso', () =>
      expect(load({ ADMIN_ORIGIN: 'http://localhost:3000' }).adminOrigin).toBe('http://localhost:3000'));
  });
  it('LDAP_HOST=mock fuori da production -> ldap.mock true', () => expect(load({ LDAP_HOST: 'mock' }).ldap.mock).toBe(true));
  it('PRIVATE_PORT vuota -> ports.private null', () => expect(load({ PRIVATE_PORT: '' }).ports.private).toBeNull());
  it('PRIVATE_PORT uguale a PUBLIC_PORT -> errore', () => bad({ PRIVATE_PORT: '8080', PUBLIC_PORT: '8080' }, /PRIVATE_PORT.*PUBLIC_PORT/));
  it('ADMIN_PORT uguale a PUBLIC_PORT -> errore', () => bad({ ADMIN_PORT: '8080' }, /ADMIN_PORT/));
  it('ADMIN_PORT uguale a PRIVATE_PORT -> errore', () => bad({ ADMIN_PORT: '8090' }, /ADMIN_PORT/));
  it.each(['0', '65536', '80a'])('porta non valida %s -> errore', (p) => bad({ PUBLIC_PORT: p }, /PUBLIC_PORT/));
  it('CIDR IPv4 con prefisso > 32 -> errore', () => bad({ TRUSTED_PROXY_CIDRS: '10.0.0.0/33' }, /TRUSTED_PROXY_CIDRS.*10\.0\.0\.0\/33/));
  it('CIDR IPv6 con prefisso > 128 -> errore', () => bad({ PRIVATE_ALLOWED_CIDRS: 'fd00::/129' }, /PRIVATE_ALLOWED_CIDRS.*\/129/));
  it.each(['10.0.0.0/0024', '10.0.0.0/+8', 'fd00::/0128', '10.0.0.0/8/8', ' /8'])(
    'CIDR rifiutato dal parser di runtime (%s) -> errore all\'avvio',
    (c) => bad({ EGRESS_INTERNAL_ALLOW: `10.20.0.0/16,${c}` }, /EGRESS_INTERNAL_ALLOW.*CIDR non valido/),
  );
  it.each(['0.0.0.0/0', '::/0', '10.0.0.0/0'])('TRUSTED_PROXY_CIDRS: %s (prefisso /0) -> errore', (c) =>
    bad({ TRUSTED_PROXY_CIDRS: `10.0.0.0/8,${c}` }, /TRUSTED_PROXY_CIDRS.*\/0/));
  it('IP senza prefisso -> errore', () => bad({ TRUSTED_PROXY_CIDRS: '10.0.0.1' }, /TRUSTED_PROXY_CIDRS.*10\.0\.0\.1/));
  it('EGRESS_INTERNAL_ALLOW: IP senza prefisso -> errore', () =>
    bad({ EGRESS_INTERNAL_ALLOW: '10.0.0.5' }, /EGRESS_INTERNAL_ALLOW.*10\.0\.0\.5/));
  it('EGRESS_INTERNAL_ALLOW: hostname -> errore', () =>
    bad({ EGRESS_INTERNAL_ALLOW: 'intranet.local' }, /EGRESS_INTERNAL_ALLOW.*intranet\.local/));
  it('base64 non valido -> errore', () => bad({ ADMIN_SESSION_KEY: '!!!not base64!!!' }, /ADMIN_SESSION_KEY.*base64/));
  it('kid con caratteri non ammessi -> errore', () =>
    bad({ APP_ENCRYPTION_KEYS: `k|1:${b64(32)}`, APP_ENCRYPTION_ACTIVE_KID: 'k|1' }, /APP_ENCRYPTION_KEYS.*kid/));
  it('kid duplicato -> errore',() => bad({ APP_ENCRYPTION_KEYS: `k1:${b64(32)},k1:${b64(32)}` }, /voce 2: kid duplicato/));
  describe('voce key:kid invertita non stampa la chiave (messaggio e stack)', () => {
    // Chiave base64 standard (con '+', '/' o '=') -> fallisce il pattern del kid.
    const padded = Buffer.alloc(32, 0xfb).toString('base64');
    // Chiave senza padding e solo alfanumerica -> passa il pattern del kid,
    // poi "k1" non e' una chiave da 32 byte.
    const alnum = Buffer.alloc(32, 0x41).toString('base64').replace(/=+$/, '');
    it.each([
      ['padded', padded],
      ['alfanumerica', alnum],
    ])('%s', (_name, key) => {
      const msg = badMsg({ APP_ENCRYPTION_KEYS: `${key}:k1` }, /APP_ENCRYPTION_KEYS.*voce 1/);
      expect(msg).not.toContain(key);
      expect(msg).not.toContain(key.slice(0, 16));
    });
    it('duplicato con kid simile a una chiave', () => {
      const msg = badMsg({ APP_ENCRYPTION_KEYS: `${alnum}:${b64(32)},${alnum}:${b64(32)}` }, /APP_ENCRYPTION_KEYS/);
      expect(msg).not.toContain(alnum.slice(0, 16));
    });
    it('chiave incollata in APP_ENCRYPTION_ACTIVE_KID', () => {
      const msg = badMsg({ APP_ENCRYPTION_ACTIVE_KID: padded }, /APP_ENCRYPTION_ACTIVE_KID/);
      expect(msg).not.toContain(padded.slice(0, 16));
    });
  });
  it('LDAP_GROUP_ROLES malformato -> errore', () => bad({ LDAP_GROUP_ROLES: 'CN=x,DC=y=superuser' }, /LDAP_GROUP_ROLES/));

  describe('LDAP senza account di servizio (bind come utente)', () => {
    const userBind = { LDAP_BIND_DN: '', LDAP_BIND_PASSWORD: '', LDAP_BASE_DN: 'DC=intranet,DC=comune,DC=example' };

    it('con account di servizio: userDomain null', () => {
      const c = load();
      expect(c.ldap.bindDn).toBe('CN=svc,DC=local');
      expect(c.ldap.userDomain).toBeNull();
    });
    it('LDAP_BIND_DN vuoto -> bindDn null, dominio UPN ricavato dai DC del base DN', () => {
      const c = load(userBind);
      expect(c.ldap.bindDn).toBeNull();
      expect(c.ldap.bindPassword).toBeNull();
      expect(c.ldap.userDomain).toBe('intranet.comune.example');
    });
    it('LDAP_USER_DOMAIN esplicito prevale sul base DN (minuscolo)', () =>
      expect(load({ ...userBind, LDAP_USER_DOMAIN: 'Comune.Example' }).ldap.userDomain).toBe('comune.example'));
    it('LDAP_USER_DOMAIN non valido -> errore', () => bad({ ...userBind, LDAP_USER_DOMAIN: 'a@b' }, /LDAP_USER_DOMAIN/));
    it('base DN senza DC e senza LDAP_USER_DOMAIN -> errore', () => bad({ ...userBind, LDAP_BASE_DN: 'O=Comune' }, /LDAP_USER_DOMAIN/));
    it('LDAP_BIND_DN senza password -> errore', () => bad({ LDAP_BIND_PASSWORD: '' }, /LDAP_BIND_PASSWORD/));
    it('LDAP_BIND_PASSWORD senza LDAP_BIND_DN -> errore', () => bad({ LDAP_BIND_DN: '' }, /LDAP_BIND_DN/));
    it('LDAP_BASE_DN resta obbligatorio', () => bad({ ...userBind, LDAP_BASE_DN: '' }, /LDAP_BASE_DN/));
  });

  describe('CA LDAP', () => {
    const withCa = (exists: boolean, over: NodeJS.ProcessEnv = {}) =>
      loadBootstrapConfig({ ...validEnv, ...over }, { fileExists: (p) => exists && p === DEFAULT_LDAP_CA_FILE });
    it('non impostata e ca.pem nel volume -> usa il volume', () => expect(withCa(true).ldap.caFile).toBe('/run/varcopa/ldap-ca/ca.pem'));
    it('non impostata e volume vuoto -> CA di sistema (null), nessun errore', () => expect(withCa(false).ldap.caFile).toBeNull());
    it('impostata -> usata cosi\' com\'e\' (se manca, errore all\'avvio del servizio LDAP)', () =>
      expect(withCa(false, { LDAP_CA_FILE: '/etc/ssl/certs/ca-certificates.crt' }).ldap.caFile).toBe('/etc/ssl/certs/ca-certificates.crt'));
  });

  describe('gruppi LDAP per nome', () => {
    it('LDAP_ADMIN_GROUP e LDAP_VIEWER_GROUP si aggiungono a LDAP_GROUP_ROLES', () => {
      const c = load({ LDAP_GROUP_ROLES: '', LDAP_ADMIN_GROUP: ' ADMIN_VARCOPA ', LDAP_VIEWER_GROUP: 'VIEWER_VARCOPA' });
      expect(c.ldap.groupRoles).toEqual({ ADMIN_VARCOPA: 'admin', VIEWER_VARCOPA: 'viewer' });
    });
    it('LDAP_ADMIN_GROUP accetta anche un DN completo', () => {
      const c = load({ LDAP_GROUP_ROLES: '', LDAP_ADMIN_GROUP: 'CN=Admin,OU=G,DC=local' });
      expect(c.ldap.groupRoles).toEqual({ 'CN=Admin,OU=G,DC=local': 'admin' });
    });
    it('stesso gruppo admin e viewer -> errore', () =>
      bad({ LDAP_GROUP_ROLES: '', LDAP_ADMIN_GROUP: 'G', LDAP_VIEWER_GROUP: 'g' }, /LDAP_VIEWER_GROUP/));
  });
  it('ADMIN_ORIGIN con path -> errore', () => bad({ ADMIN_ORIGIN: 'https://admin.intranet/panel' }, /ADMIN_ORIGIN/));
  it('variabile obbligatoria mancante -> errore', () => bad({ DATABASE_URL: undefined }, /DATABASE_URL/));
  it('NODE_ENV mancante -> errore (nessun default)', () => bad({ NODE_ENV: undefined }, /NODE_ENV/));
  it('NODE_ENV non valido -> errore', () => bad({ NODE_ENV: 'prod' }, /NODE_ENV.*prod/));
  it('il messaggio d\'errore non contiene il valore del segreto', () => {
    const badKey = Buffer.alloc(16, 9).toString('base64');
    expect(badMsg({ APP_ENCRYPTION_KEYS: `k1:${badKey}` }, /APP_ENCRYPTION_KEYS/)).not.toContain(badKey);
    const badSession = 'c2VjcmV0LXNlc3Npb24tdG9vLXNob3J0';
    expect(badMsg({ ADMIN_SESSION_KEY: badSession }, /ADMIN_SESSION_KEY/)).not.toContain(badSession);
  });
});
