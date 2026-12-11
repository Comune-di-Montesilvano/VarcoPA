import { describe, expect, it } from 'vitest';
import { trustedProxyReport } from './trusted-proxy-report.js';

describe('trustedProxyReport', () => {
  it('production senza proxy fidati: avviso per listener pubblico e admin', () => {
    const lines = trustedProxyReport({ nodeEnv: 'production', trustedProxyCidrs: [] });
    const warns = lines.filter((l) => l.level === 'warn').map((l) => l.message);
    expect(warns).toHaveLength(2);
    expect(warns[0]).toMatch(/listener pubblico.*TRUSTED_PROXY_CIDRS vuoto/);
    expect(warns[1]).toMatch(/listener admin.*TRUSTED_PROXY_CIDRS vuoto/);
    expect(lines.find((l) => l.level === 'log')?.message).toMatch(/nessuno/);
  });

  it('production con proxy fidati: nessun avviso, configurazione effettiva nel log', () => {
    const lines = trustedProxyReport({ nodeEnv: 'production', trustedProxyCidrs: ['10.89.0.0/24', '192.0.2.10/32'] });
    expect(lines).toEqual([
      { level: 'log', message: expect.stringContaining('2 CIDR [10.89.0.0/24, 192.0.2.10/32]') },
    ]);
  });

  it('fuori da production lista vuota: solo il log informativo', () => {
    const lines = trustedProxyReport({ nodeEnv: 'development', trustedProxyCidrs: [] });
    expect(lines.map((l) => l.level)).toEqual(['log']);
  });
});
