import { describe, it, expect, vi } from 'vitest';
import { ConfigCache, type AccessSubscriber, type LoadedKey } from './config-cache.js';
import { generatePublicKey } from './public-key.format.js';

const k = generatePublicKey();
const active: LoadedKey = { record: { id: k.id, name: 'a', origins: ['https://a.example'], allowServer: false, status: 'active' }, secret: k.secret };

describe('ConfigCache', () => {
  it('prima del primo refresh: observe, nessuna chiave', () => {
    const c = new ConfigCache({ load: vi.fn() });
    expect(c.snapshot().mode).toBe('observe');
    expect(c.snapshot().keys.size).toBe(0);
  });

  it('verifica del segreto senza DB', async () => {
    const c = new ConfigCache({ load: async () => ({ mode: 'enforce', keys: [active] }) });
    await c.refresh();
    const s = c.snapshot();
    expect(s.verifySecret(k.id, k.secret)).toBe(true);
    expect(s.verifySecret(k.id, generatePublicKey().secret)).toBe(false);
    expect(s.verifySecret('IGNOTO', k.secret)).toBe(false);
    expect(s.allOrigins.has('https://a.example')).toBe(true);
  });

  it('nessun segreto in chiaro nello snapshot', async () => {
    const c = new ConfigCache({ load: async () => ({ mode: 'enforce', keys: [active] }) });
    await c.refresh();
    expect(JSON.stringify([...c.snapshot().keys.values()])).not.toContain(k.secret);
  });

  it('revocata o non decifrabile: segreto mai valido, origini escluse', async () => {
    const c = new ConfigCache({
      load: async () => ({ mode: 'enforce', keys: [{ record: { ...active.record, status: 'revoked' }, secret: k.secret }] }),
    });
    await c.refresh();
    expect(c.snapshot().verifySecret(k.id, k.secret)).toBe(false);
    expect(c.snapshot().allOrigins.size).toBe(0);
    expect(c.snapshot().keys.get(k.id)?.status).toBe('revoked');
  });

  it('refresh fallito: resta l\'ultima copia', async () => {
    let fail = false;
    const c = new ConfigCache({ load: async () => (fail ? Promise.reject(new Error('db giu')) : { mode: 'enforce' as const, keys: [active] }) });
    await c.refresh();
    fail = true;
    await expect(c.refresh()).resolves.toBeUndefined();
    expect(c.snapshot().mode).toBe('enforce');
    expect(c.snapshot().verifySecret(k.id, k.secret)).toBe(true);
  });

  it('evento access:changed o settings:changed → refresh', async () => {
    const load = vi.fn(async () => ({ mode: 'observe' as const, keys: [] }));
    let handler: ((ch: string, msg: string) => void) | undefined;
    const sub: AccessSubscriber = {
      subscribe: vi.fn(async () => 1),
      unsubscribe: vi.fn(async () => 1),
      on: (_e, l) => (handler = l),
    };
    const c = new ConfigCache({ load });
    await c.start(sub);
    expect(sub.subscribe).toHaveBeenCalledWith('access:changed', 'settings:changed');
    handler?.('access:changed', 'x');
    handler?.('altro', 'x');
    await c.refresh();
    expect(load.mock.calls.length).toBeGreaterThanOrEqual(2);
    await c.stop();
  });

  it('iscrizione fallita non blocca l\'avvio', async () => {
    const sub: AccessSubscriber = { subscribe: () => Promise.reject(new Error('redis giu')), unsubscribe: async () => 1, on: () => undefined };
    const c = new ConfigCache({ load: async () => ({ mode: 'observe', keys: [] }) });
    await expect(c.start(sub)).resolves.toBeUndefined();
    await c.stop();
  });

  it('start: prima lettura fallita → lancia (mai observe di ripiego)', async () => {
    const c = new ConfigCache({ load: () => Promise.reject(new Error('db giu')) });
    await expect(c.start(null)).rejects.toThrow('db giu');
  });

  it('start non attende la subscribe (Redis giu\' all\'avvio: comando in coda per sempre)', async () => {
    const sub: AccessSubscriber = { subscribe: () => new Promise(() => undefined), unsubscribe: () => new Promise(() => undefined), on: () => undefined };
    const c = new ConfigCache({ load: async () => ({ mode: 'enforce', keys: [active] }) });
    await c.start(sub);
    expect(c.snapshot().mode).toBe('enforce');
    await c.stop();
  });
});
