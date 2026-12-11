import { describe, it, expect } from 'vitest';
import { RateLimitService, type RateLimitPipeline, type RateLimitRedis } from './rate-limit.service.js';

const T0 = 1_800_000_000_000; // multiplo di 60 s

function fakeRedis(behaviour: 'ok' | 'fail'): RateLimitRedis & { counts: Map<string, number> } {
  const counts = new Map<string, number>();
  return {
    counts,
    decr: async (k: string) => {
      if (behaviour === 'fail') throw new Error('Stream isn\'t writeable');
      const n = (counts.get(k) ?? 0) - 1;
      counts.set(k, n);
      return n;
    },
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

  it('acquire/release: il conteggio annullato libera il posto (Redis, Redis giu\', memoria)', async () => {
    for (const redis of [fakeRedis('ok'), fakeRedis('fail'), null]) {
      const svc = new RateLimitService(redis, () => T0);
      const a = await svc.acquire('b', 2, 60);
      const b = await svc.acquire('b', 2, 60);
      expect([a.allowed, b.allowed]).toEqual([true, true]);
      expect((await svc.acquire('b', 2, 60)).allowed).toBe(false);
      await a.release();
      await a.release(); // idempotente: un solo decremento
      // 3 conteggi - 1 rilascio = 2: il prossimo supera ancora il limite.
      expect((await svc.acquire('b', 3, 60)).allowed).toBe(true);
      expect((await svc.acquire('b', 3, 60)).allowed).toBe(false);
    }
  });

  it('release dopo il cambio di finestra non tocca la finestra nuova', async () => {
    let t = T0;
    for (const redis of [fakeRedis('ok'), null]) {
      t = T0;
      const svc = new RateLimitService(redis, () => t);
      const a = await svc.acquire('b', 1, 60);
      t += 60_000;
      expect((await svc.acquire('b', 1, 60)).allowed).toBe(true);
      await a.release();
      expect((await svc.acquire('b', 1, 60)).allowed).toBe(false);
    }
  });

  it('retryAfter = secondi alla fine della finestra (min 1)', () => {
    expect(new RateLimitService(null, () => T0 + 15_000).retryAfter(60)).toBe(45);
    expect(new RateLimitService(null, () => T0 + 59_999).retryAfter(60)).toBe(1);
  });

  it('memoria piena: eliminati i bucket meno recenti, non tutti', async () => {
    const svc = new RateLimitService(null, () => T0, 'rl:', 10);
    expect(await svc.hit('attivo', 1, 60)).toBe(true);
    for (let i = 0; i < 8; i++) await svc.hit(`b${i}`, 1, 60);
    for (let i = 8; i < 20; i++) await svc.hit(`b${i}`, 1, 60);
    expect(await svc.hit('b19', 1, 60)).toBe(false); // recente: contatore conservato
    expect(await svc.hit('b0', 1, 60)).toBe(true); // vecchio: eliminato
  });
});
