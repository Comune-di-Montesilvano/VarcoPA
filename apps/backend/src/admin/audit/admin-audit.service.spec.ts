import { describe, it, expect } from 'vitest';
import { AdminAuditService, redactSecrets, type AuditDb } from './admin-audit.service.js';

function fakeDb(): AuditDb & { calls: { sql: string; params: unknown[] }[] } {
  const calls: { sql: string; params: unknown[] }[] = [];
  return {
    calls,
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      return [];
    },
  };
}

describe('redactSecrets', () => {
  it('rimuove ricorsivamente secret, token, password (anche in array e con maiuscole/composti)', () => {
    const out = redactSecrets({
      name: 'n',
      token: 'vpa1p.X',
      nested: { Password: 'p', bindPassword: 'b', secret_enc: 'v1:k1:..', keep: 1, list: [{ accessToken: 't', ok: true }] },
    });
    expect(out).toEqual({ name: 'n', nested: { keep: 1, list: [{ ok: true }] } });
  });

  it('rimuove anche authorization, api key, chiavi private, cookie, session key', () => {
    expect(
      redactSecrets({
        Authorization: 'Bearer x',
        apiKey: 'a',
        'api-key': 'b',
        api_key: 'c',
        privateKey: 'd',
        private_key: 'e',
        cookie: 'vpa_admin=x',
        sessionKey: 'f',
        session_key: 'g',
        keep: 'ok',
      }),
    ).toEqual({ keep: 'ok' });
  });

  it('valori primitivi e null invariati; riferimenti circolari interrotti', () => {
    expect(redactSecrets('x')).toBe('x');
    expect(redactSecrets(null)).toBeNull();
    const a: Record<string, unknown> = { v: 1 };
    a['self'] = a;
    expect(redactSecrets(a)).toEqual({ v: 1, self: '[circolare]' });
  });
});

describe('AdminAuditService', () => {
  it('scrive actor/action/target e before/after senza segreti', async () => {
    const db = fakeDb();
    await new AdminAuditService(db).log({ actor: 'a', action: 'x', target: 't', after: { token: 'vpa1p.X', name: 'n' } });
    expect(db.calls).toHaveLength(1);
    const call = db.calls[0];
    expect(call?.sql).toMatch(/insert into admin_audit/);
    expect(call?.params).toEqual(['a', 'x', 't', null, JSON.stringify({ name: 'n' })]);
    expect(JSON.stringify(call?.params)).not.toContain('vpa1p.X');
  });

  it('usa il gestore di transazione passato, se presente', async () => {
    const own = fakeDb();
    const tx = fakeDb();
    await new AdminAuditService(own).log({ actor: 'a', action: 'x', target: 't' }, tx);
    expect(own.calls).toHaveLength(0);
    expect(tx.calls).toHaveLength(1);
  });
});
