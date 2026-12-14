import { describe, expect, it } from 'vitest';
import { ldapReport } from './ldap-report.js';

describe('ldapReport', () => {
  it('ldap:// in chiaro: avviso esplicito, senza credenziali nel testo', () => {
    const lines = ldapReport({ url: 'ldap://dc.local:389', mock: false });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe('warn');
    expect(lines[0]?.message).toMatch(/ATTENZIONE.*LDAP in chiaro.*password/);
  });

  it('ldaps:// e mock: nessun avviso', () => {
    expect(ldapReport({ url: 'ldaps://dc.local:636', mock: false })).toEqual([]);
    expect(ldapReport({ url: 'mock', mock: true })).toEqual([]);
  });
});
