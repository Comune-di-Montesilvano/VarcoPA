import { describe, it, expect } from 'vitest';
import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import type { AppSettingsService } from '../../settings/app-settings.service.js';
import { AuthModeLockError, assertAuthModeAllowed, markRealAuthSeen } from './auth-mode-lock.js';

function fakeSettings(initial: Record<string, unknown> = {}, failGet = false) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const settings = {
    get: async (key: string) => {
      if (failGet) throw new Error('db giu');
      return store.has(key) ? store.get(key) : false;
    },
    set: async (key: string, value: unknown) => void store.set(key, value),
  } as unknown as AppSettingsService;
  return { settings, store };
}

const cfg = (mock: boolean, nodeEnv: BootstrapConfig['nodeEnv'] = 'development') =>
  ({ nodeEnv, ldap: { mock, url: mock ? 'mock' : 'ldaps://dc:636' } }) as BootstrapConfig;

describe('assertAuthModeAllowed', () => {
  it('mock ammesso se non si e\' mai visto un login LDAP reale', async () => {
    await expect(assertAuthModeAllowed(cfg(true), fakeSettings().settings)).resolves.toBeUndefined();
  });

  it('dopo authRealSeen il mock è rifiutato', async () => {
    const { settings } = fakeSettings();
    await settings.set('system.authRealSeen', true, 'sys');
    await expect(assertAuthModeAllowed(cfg(true), settings)).rejects.toThrow(AuthModeLockError);
  });

  it('mock in production sempre rifiutato', async () => {
    await expect(assertAuthModeAllowed(cfg(true, 'production'), fakeSettings().settings)).rejects.toThrow(/production/);
  });

  it('marker illeggibile → mock rifiutato (fail closed)', async () => {
    await expect(assertAuthModeAllowed(cfg(true), fakeSettings({}, true).settings)).rejects.toThrow(AuthModeLockError);
  });

  it('LDAP reale sempre ammesso', async () => {
    await expect(assertAuthModeAllowed(cfg(false), fakeSettings({ 'system.authRealSeen': true }).settings)).resolves.toBeUndefined();
  });
});

describe('markRealAuthSeen', () => {
  it('scrive il marker una volta sola (il primo valore resta)', async () => {
    const { settings, store } = fakeSettings();
    await markRealAuthSeen(settings, () => new Date('2026-12-11T10:00:00Z'));
    await markRealAuthSeen(settings, () => new Date('2026-12-12T10:00:00Z'));
    expect(store.get('system.authRealSeen')).toBe('2026-12-11T10:00:00.000Z');
  });
});
