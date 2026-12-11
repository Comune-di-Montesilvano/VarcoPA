import { describe, it, expect } from 'vitest';
import { RateLimitService, type RateLimitPipeline, type RateLimitRedis } from './rate-limit.service.js';

const T0 = 1_800_000_000_000; // multiplo di 60 s

function fakeRedis(behaviour: 'ok' | 'fail'): RateLimitRedis & { counts: Map<string, number> } {
  const counts = new Map<string, number>();
  return {
    counts,
    multi() {
      let key = '';
      const p: RateLimitPipeline = {
        incr: (k) => ((key = k), p),
        expire: () => p,
        exec: async () => {
          if (behaviour === 'fail') throw new Error('Stream isn\'t writeable');
          const n = (counts.get(key) ?? 0) + 1;
          counts.set(key, n);
          return [[null, n], [null, 1]];
        },
      };
      return p;
    },
  };
}

describe('RateLimitService', () => {
  it('Redis: entro il limite true, oltre false', async () => {
    const r = fakeRedis('ok');
    const svc = new RateLimitService(r, () => T0);
    for (let i = 0; i < 3; i++) expect(await svc.hit('b', 3, 60)).toBe(true);
    expect(await svc.hit('b', 3, 60)).toBe(false);
    expect([...r.counts.keys()][0]).toBe(`rl:b:60:${T0 / 60_000}`);
  });

  it('Redis giu\' → contatore in memoria', async () => {
    const svc = new RateLimitService(fakeRedis('fail'), () => T0);
    for (let i = 0; i < 2; i++) expect(await svc.hit('b', 2, 60)).toBe(true);
    expect(await svc.hit('b', 2, 60)).toBe(false);
  });

  it('memoria: nuova finestra azzera il contatore', async () => {
    let t = T0;
    const svc = new RateLimitService(null, () => t);
    expect(await svc.hit('b', 1, 60)).toBe(true);
    expect(await svc.hit('b', 1, 60)).toBe(false);
    t += 60_000;
    expect(await svc.hit('b', 1, 60)).toBe(true);
  });

  it('retryAfter = secondi alla fine della finestra (min 1)', () => {
    expect(new RateLimitService(null, () => T0 + 15_000).retryAfter(60)).toBe(45);
    expect(new RateLimitService(null, () => T0 + 59_999).retryAfter(60)).toBe(1);
  });
});
