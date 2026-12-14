import { EventEmitter } from 'node:events';
import ldapjs from 'ldapjs';
import { describe, it, expect, vi } from 'vitest';
import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import { LdapService, LdapUnavailableError, type LdapClientLike } from './ldap.service.js';

type LdapCfg = BootstrapConfig['ldap'];

const ADMIN_GROUP = 'CN=VarcoPA-Admin,OU=Gruppi,DC=comune,DC=example';
const VIEWER_GROUP = 'CN=VarcoPA-Viewer,OU=Gruppi,DC=comune,DC=example';

const realCfg = (over: Partial<LdapCfg> = {}): LdapCfg => ({
  url: 'ldaps://dc.comune.example:636',
  mock: false,
  bindDn: 'CN=svc-varcopa,OU=Servizi,DC=comune,DC=example',
  bindPassword: 'svc-pass',
  baseDn: 'DC=comune,DC=example',
  groupRoles: { [ADMIN_GROUP]: 'admin', [VIEWER_GROUP]: 'viewer' },
  caFile: '/run/secrets/ldap-ca.pem',
  userDomain: null,
  ...over,
});

interface Entry {
  dn: string;
  memberOf: string[];
  sAMAccountName?: string;
}

/** Client ldapjs finto: credenziali valide per DN, voci restituite dalla ricerca. */
function fakeClient(opts: { users?: Record<string, string>; entries?: Entry[]; bindError?: Error; sizeExceeded?: boolean }) {
  const calls = { binds: [] as string[], searches: [] as { base: string; options: ldapjs.SearchOptions }[], destroyed: false };
  const ee = new EventEmitter();
  const client: LdapClientLike = {
    on: (ev, fn) => (ee.on(ev, fn), client),
    bind(dn, password, cb) {
      calls.binds.push(dn);
      if (opts.bindError) return void setImmediate(() => cb(opts.bindError ?? null));
      const svc = dn === realCfg().bindDn && password === 'svc-pass';
      const ok = svc || (opts.users?.[dn] !== undefined && opts.users[dn] === password);
      if (ok) return void setImmediate(() => cb(null));
      const err = Object.assign(new Error('Invalid Credentials'), { name: 'InvalidCredentialsError', code: 49 });
      // Come ldapjs 3 (sendResult): 'resultError' sul client PRIMA della callback.
      setImmediate(() => {
        ee.emit('resultError', err);
        cb(err);
      });
    },
    search(base, options, cb) {
      calls.searches.push({ base, options });
      const res = new EventEmitter();
      setImmediate(() => {
        cb(null, res);
        for (const e of opts.entries ?? []) {
          const attributes = [{ type: 'memberOf', values: e.memberOf }];
          if (e.sAMAccountName) attributes.push({ type: 'sAMAccountName', values: [e.sAMAccountName] });
          res.emit('searchEntry', { pojo: { objectName: e.dn, attributes } });
        }
        if (opts.sizeExceeded) {
          const err = Object.assign(new Error('Size Limit Exceeded'), { name: 'SizeLimitExceededError', code: 4 });
          ee.emit('resultError', err);
          res.emit('error', err);
          return;
        }
        res.emit('end', { status: 0 });
      });
    },
    destroy() {
      calls.destroyed = true;
    },
  };
  return { client, calls, ee };
}

const USER_DN = 'CN=Mario Rossi,OU=Utenti,DC=comune,DC=example';

describe('LdapService (mock)', () => {
  const mock = new LdapService({ ...realCfg(), url: 'mock', mock: true, caFile: null });

  it('admin/admin → admin, viewer/viewer → viewer', async () => {
    expect(await mock.authenticate('admin', 'admin')).toEqual({ username: 'admin', role: 'admin' });
    expect(await mock.authenticate('viewer', 'viewer')).toEqual({ username: 'viewer', role: 'viewer' });
  });

  it('credenziali errate, utente ignoto, password vuota → null', async () => {
    expect(await mock.authenticate('admin', 'x')).toBeNull();
    expect(await mock.authenticate('viewer', 'admin')).toBeNull();
    expect(await mock.authenticate('nessuno', 'admin')).toBeNull();
    expect(await mock.authenticate('admin', '')).toBeNull();
  });

  it('filtro LDAP con caratteri speciali non altera la query', async () => {
    expect(await mock.authenticate('a*)(uid=*', 'x')).toBeNull();
  });
});

describe('LdapService (reale, client finto)', () => {
  const make = (fake: ReturnType<typeof fakeClient>, cfg: LdapCfg = realCfg()) => {
    const createClient = vi.fn((_o: ldapjs.ClientOptions) => fake.client);
    const readFile = vi.fn((_p: string) => Buffer.from('CA-PEM'));
    return { svc: new LdapService(cfg, { createClient, readFile }), createClient, readFile };
  };

  it('ldaps: TLS con la CA configurata e rejectUnauthorized true', async () => {
    const fake = fakeClient({ entries: [] });
    const { svc, createClient, readFile } = make(fake);
    await svc.authenticate('mario', 'pw');
    expect(readFile).toHaveBeenCalledWith('/run/secrets/ldap-ca.pem');
    const opts = createClient.mock.calls[0]?.[0] as ldapjs.ClientOptions & { tlsOptions: Record<string, unknown> };
    expect(opts.url).toBe('ldaps://dc.comune.example:636');
    expect(opts.tlsOptions).toEqual({ ca: Buffer.from('CA-PEM'), rejectUnauthorized: true });
    expect(opts.reconnect).toBe(false);
    expect(fake.calls.destroyed).toBe(true);
  });

  it('ldaps senza CA file: verifica comunque il certificato (CA di sistema)', async () => {
    const fake = fakeClient({ entries: [] });
    const { svc, createClient } = make(fake, realCfg({ caFile: null }));
    await svc.authenticate('mario', 'pw');
    const opts = createClient.mock.calls[0]?.[0] as ldapjs.ClientOptions & { tlsOptions: Record<string, unknown> };
    expect(opts.tlsOptions).toEqual({ rejectUnauthorized: true });
  });

  it('filtro LDAP con caratteri speciali non altera la query', async () => {
    const fake = fakeClient({ entries: [] });
    const { svc } = make(fake);
    expect(await svc.authenticate('a*)(uid=*', 'x')).toBeNull();
    const filter = fake.calls.searches[0]?.options.filter;
    expect(filter).toBeInstanceOf(ldapjs.OrFilter);
    // Ogni valore e' un EqualityFilter: i metacaratteri restano dati (escape RFC 4515 sul filo).
    expect(String(filter)).toBe(
      '(|(sAMAccountName=a\\2a\\29\\28uid=\\2a)(userPrincipalName=a\\2a\\29\\28uid=\\2a)(uid=a\\2a\\29\\28uid=\\2a))',
    );
    expect(fake.calls.searches[0]?.base).toBe('DC=comune,DC=example');
    expect(fake.calls.searches[0]?.options.attributes).toEqual(['memberOf', 'sAMAccountName', 'uid']);
  });

  it('password vuota → null senza alcuna connessione (niente bind anonimo)', async () => {
    const fake = fakeClient({});
    const { svc, createClient } = make(fake);
    expect(await svc.authenticate('mario', '')).toBeNull();
    expect(await svc.authenticate('', 'pw')).toBeNull();
    expect(createClient).not.toHaveBeenCalled();
  });

  it('utente nel gruppo admin: bind di servizio, ricerca, bind sul DN trovato → admin', async () => {
    const fake = fakeClient({ users: { [USER_DN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: [ADMIN_GROUP.toLowerCase(), 'CN=Altro,DC=x'] }] });
    const { svc } = make(fake);
    expect(await svc.authenticate('mario', 'pw')).toEqual({ username: 'mario', role: 'admin' });
    expect(fake.calls.binds).toEqual([realCfg().bindDn, USER_DN]);
  });

  it('admin prevale su viewer; solo viewer → viewer', async () => {
    const both = fakeClient({ users: { [USER_DN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: [VIEWER_GROUP, ADMIN_GROUP] }] });
    expect(await make(both).svc.authenticate('mario', 'pw')).toEqual({ username: 'mario', role: 'admin' });
    const viewer = fakeClient({ users: { [USER_DN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: [VIEWER_GROUP] }] });
    expect(await make(viewer).svc.authenticate('mario', 'pw')).toEqual({ username: 'mario', role: 'viewer' });
  });

  it('password errata → null', async () => {
    const fake = fakeClient({ users: { [USER_DN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: [ADMIN_GROUP] }] });
    expect(await make(fake).svc.authenticate('mario', 'sbagliata')).toBeNull();
  });

  it('regressione: resultError emesso prima della callback (49) → null, non LdapUnavailableError', async () => {
    const fake = fakeClient({ users: { [USER_DN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: [ADMIN_GROUP] }] });
    await expect(make(fake).svc.authenticate('mario', 'sbagliata')).resolves.toBeNull();
  });

  it('regressione: sizeLimitExceeded (4) con resultError → null (ambiguo), nessun bind utente', async () => {
    const fake = fakeClient({ users: { [USER_DN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: [ADMIN_GROUP] }], sizeExceeded: true });
    await expect(make(fake).svc.authenticate('mario', 'pw')).resolves.toBeNull();
    expect(fake.calls.binds).toEqual([realCfg().bindDn]);
  });

  it('username del principal = nome canonico della directory, non l\'input', async () => {
    const fake = fakeClient({ users: { [USER_DN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: [ADMIN_GROUP], sAMAccountName: 'mario' }] });
    expect(await make(fake).svc.authenticate('MARIO@comune.example', 'pw')).toEqual({ username: 'mario', role: 'admin' });
  });

  it('senza attributo canonico: username digitato, minuscolo e senza spazi', async () => {
    const fake = fakeClient({ users: { [USER_DN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: [ADMIN_GROUP] }] });
    expect(await make(fake).svc.authenticate('  Mario.Rossi ', 'pw')).toEqual({ username: 'mario.rossi', role: 'admin' });
  });

  it('nessun gruppo mappato → null', async () => {
    const fake = fakeClient({ users: { [USER_DN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: ['CN=Altro,DC=x'] }] });
    expect(await make(fake).svc.authenticate('mario', 'pw')).toBeNull();
  });

  it('ricerca ambigua (piu\' voci) → null senza bind utente', async () => {
    const fake = fakeClient({
      users: { [USER_DN]: 'pw' },
      entries: [
        { dn: USER_DN, memberOf: [ADMIN_GROUP] },
        { dn: 'CN=Altro,DC=x', memberOf: [ADMIN_GROUP] },
      ],
    });
    expect(await make(fake).svc.authenticate('mario', 'pw')).toBeNull();
    expect(fake.calls.binds).toEqual([realCfg().bindDn]);
  });

  it('LDAP irraggiungibile o account di servizio rifiutato → LdapUnavailableError (mai null)', async () => {
    const down = fakeClient({ bindError: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    await expect(make(down).svc.authenticate('mario', 'pw')).rejects.toThrow(LdapUnavailableError);
    const badSvc = fakeClient({ users: {} });
    await expect(make(badSvc, realCfg({ bindPassword: 'errata' })).svc.authenticate('mario', 'pw')).rejects.toThrow(LdapUnavailableError);
  });

  it('gruppo per nome (senza "="): confronto con il CN di memberOf, case-insensitive', async () => {
    const fake = fakeClient({ users: { [USER_DN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: ['CN=Admin_VarcoPA,OU=COMUNE-MS,DC=comune,DC=example'] }] });
    const { svc } = make(fake, realCfg({ groupRoles: { ADMIN_VARCOPA: 'admin' } }));
    expect(await svc.authenticate('mario', 'pw')).toEqual({ username: 'mario', role: 'admin' });
  });

  it('gruppo per nome: conta solo il primo RDN, non le OU (OU=ADMIN_VARCOPA non basta)', async () => {
    const fake = fakeClient({ users: { [USER_DN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: ['CN=Altro,OU=ADMIN_VARCOPA,DC=comune,DC=example'] }] });
    const { svc } = make(fake, realCfg({ groupRoles: { ADMIN_VARCOPA: 'admin' } }));
    expect(await svc.authenticate('mario', 'pw')).toBeNull();
  });

  it('gruppo per nome con virgola escapata nel CN', async () => {
    const fake = fakeClient({ users: { [USER_DN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: ['CN=Admin\\, VarcoPA,OU=G,DC=comune,DC=example'] }] });
    const { svc } = make(fake, realCfg({ groupRoles: { 'Admin, VarcoPA': 'admin' } }));
    expect(await svc.authenticate('mario', 'pw')).toEqual({ username: 'mario', role: 'admin' });
  });

  it('errore di connessione emesso dal client → LdapUnavailableError, il messaggio non contiene la password', async () => {
    const fake = fakeClient({});
    fake.client.bind = () => setImmediate(() => fake.ee.emit('connectError', new Error('getaddrinfo ENOTFOUND')));
    const err = await make(fake).svc.authenticate('mario', 'pw-segreta').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LdapUnavailableError);
    expect(String((err as Error).message)).not.toContain('pw-segreta');
    expect(String((err as Error).message)).not.toContain('svc-pass');
  });
});

describe('LdapService (bind come utente, senza account di servizio)', () => {
  const UPN = 'mario@comune.example';
  const userCfg = (over: Partial<LdapCfg> = {}) => realCfg({ bindDn: null, bindPassword: null, userDomain: 'comune.example', ...over });
  const make = (fake: ReturnType<typeof fakeClient>, cfg: LdapCfg = userCfg()) =>
    new LdapService(cfg, { createClient: () => fake.client, readFile: () => Buffer.from('CA-PEM') });

  it('bind come <utente>@<dominio>, poi ricerca della propria voce → ruolo da memberOf', async () => {
    const fake = fakeClient({ users: { [UPN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: [ADMIN_GROUP], sAMAccountName: 'mario' }] });
    expect(await make(fake).authenticate('Mario', 'pw')).toEqual({ username: 'mario', role: 'admin' });
    expect(fake.calls.binds).toEqual([UPN]);
    expect(fake.calls.searches[0]?.base).toBe('DC=comune,DC=example');
  });

  it('password errata → null, nessuna ricerca', async () => {
    const fake = fakeClient({ users: { [UPN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: [ADMIN_GROUP] }] });
    expect(await make(fake).authenticate('mario', 'sbagliata')).toBeNull();
    expect(fake.calls.searches).toEqual([]);
  });

  it('username con caratteri non ammessi (@, \\, virgola, =, spazi interni, filtro) → null senza connessione', async () => {
    for (const u of ['mario@altro.dominio', 'DOMINIO\\mario', 'a,b', 'cn=x', 'mario rossi', 'a*)(uid=*']) {
      const fake = fakeClient({ users: { [UPN]: 'pw' } });
      const created = vi.fn(() => fake.client);
      const svc = new LdapService(userCfg(), { createClient: created, readFile: () => Buffer.from('') });
      expect(await svc.authenticate(u, 'pw')).toBeNull();
      expect(created).not.toHaveBeenCalled();
    }
  });

  it('utente senza gruppo mappato → null', async () => {
    const fake = fakeClient({ users: { [UPN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: ['CN=Altro,DC=x'] }] });
    expect(await make(fake).authenticate('mario', 'pw')).toBeNull();
  });

  it('voce non trovata o ambigua dopo il bind → null', async () => {
    expect(await make(fakeClient({ users: { [UPN]: 'pw' }, entries: [] })).authenticate('mario', 'pw')).toBeNull();
    const amb = fakeClient({ users: { [UPN]: 'pw' }, entries: [{ dn: USER_DN, memberOf: [ADMIN_GROUP] }], sizeExceeded: true });
    expect(await make(amb).authenticate('mario', 'pw')).toBeNull();
  });

  it('LDAP irraggiungibile → LdapUnavailableError', async () => {
    const down = fakeClient({ bindError: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    await expect(make(down).authenticate('mario', 'pw')).rejects.toThrow(LdapUnavailableError);
  });
});
