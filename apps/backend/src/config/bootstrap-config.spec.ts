import { describe, it, expect } from 'vitest';
import { BootstrapConfigError, loadBootstrapConfig } from './bootstrap-config.js';

const b64 = (n: number): string => Buffer.alloc(n, 7).toString('base64');

const validEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  PUBLIC_PORT: '8080',
  PRIVATE_PORT: '8081',
  ADMIN_PORT: '8082',
  APP_ENCRYPTION_KEYS: `k1:${b64(32)},k2:${b64(32)}`,
  APP_ENCRYPTION_ACTIVE_KID: 'k1',
  ADMIN_SESSION_KEY: b64(48),
  ADMIN_ORIGIN: 'https://varcopa-admin.intranet',
  TRUSTED_PROXY_CIDRS: '10.0.0.0/8,fd00::/8',
  PRIVATE_ALLOWED_CIDRS: '192.168.0.0/16',
  EGRESS_INTERNAL_ALLOW: 'intranet.local',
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
    expect(c.ports).toEqual({ public: 8080, private: 8081, admin: 8082 });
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
  it('rifiuta chiavi di cifratura non da 32 byte', () => expect(() => load({ APP_ENCRYPTION_KEYS: 'k1:' + b64(16) })).toThrow(BootstrapConfigError));
  it('rifiuta activeKid assente dal keyring', () => expect(() => load({ APP_ENCRYPTION_ACTIVE_KID: 'k9' })).toThrow(/k9/));
  it('rifiuta ADMIN_SESSION_KEY sotto 48 byte', () => expect(() => load({ ADMIN_SESSION_KEY: b64(32) })).toThrow(BootstrapConfigError));
  it('in production rifiuta LDAP mock', () => expect(() => load({ NODE_ENV: 'production', LDAP_HOST: 'mock' })).toThrow(/mock/));
  it('in production rifiuta ldap:// in chiaro', () => expect(() => load({ NODE_ENV: 'production', LDAP_HOST: 'ldap://dc:389' })).toThrow(/ldaps/));
  it('LDAP_HOST=mock fuori da production → ldap.mock true', () => expect(load({ LDAP_HOST: 'mock' }).ldap.mock).toBe(true));
  it('PRIVATE_PORT vuota → ports.private null', () => expect(load({ PRIVATE_PORT: '' }).ports.private).toBeNull());
  it('PRIVATE_PORT uguale a PUBLIC_PORT → errore', () => expect(() => load({ PRIVATE_PORT: '8080', PUBLIC_PORT: '8080' })).toThrow());
  it('ADMIN_PORT uguale a PUBLIC_PORT → errore', () => expect(() => load({ ADMIN_PORT: '8080' })).toThrow());
  it('CIDR non valido → errore', () => expect(() => load({ TRUSTED_PROXY_CIDRS: '10.0.0.0/33' })).toThrow());
});
