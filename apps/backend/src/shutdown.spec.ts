import { describe, it, expect, vi } from 'vitest';
import { createCloseAll } from './shutdown.js';

describe('createCloseAll', () => {
  it('chiude app e DataSource una sola volta anche se chiamato piu\' volte', async () => {
    const app = { close: vi.fn(async () => {}) };
    const ds = { destroy: vi.fn(async () => {}) };
    const closeAll = createCloseAll([app], ds, vi.fn());
    await Promise.all([closeAll(), closeAll()]);
    await closeAll();
    expect(app.close).toHaveBeenCalledTimes(1);
    expect(ds.destroy).toHaveBeenCalledTimes(1);
  });

  it('chiude le app prima del DataSource', async () => {
    const order: string[] = [];
    const app = { close: vi.fn(async () => void order.push('app')) };
    const ds = { destroy: vi.fn(async () => void order.push('ds')) };
    await createCloseAll([app], ds, vi.fn())();
    expect(order).toEqual(['app', 'ds']);
  });

  it('vede le app aggiunte dopo la creazione', async () => {
    const apps: { close: () => Promise<void> }[] = [];
    const closeAll = createCloseAll(apps, { destroy: async () => {} }, vi.fn());
    const late = { close: vi.fn(async () => {}) };
    apps.push(late);
    await closeAll();
    expect(late.close).toHaveBeenCalledTimes(1);
  });

  it('errori di close/destroy registrati, mai propagati', async () => {
    const log = vi.fn();
    const app = { close: vi.fn(async () => Promise.reject(new Error('app ko'))) };
    const ds = { destroy: vi.fn(async () => Promise.reject(new Error('db ko'))) };
    await expect(createCloseAll([app], ds, log)()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('chiude afterApps dopo le app e prima del DataSource (osservazioni scritte con il pool aperto)', async () => {
    const order: string[] = [];
    const app = { close: vi.fn(async () => void order.push('app')) };
    const access = { close: vi.fn(async () => void order.push('access')) };
    const ds = { destroy: vi.fn(async () => void order.push('ds')) };
    await createCloseAll([app], ds, vi.fn(), [access])();
    expect(order).toEqual(['app', 'access', 'ds']);
  });
});
