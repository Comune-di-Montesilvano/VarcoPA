import { Logger } from '@nestjs/common';

/** Sottoinsieme di ioredis usato: MULTI con INCR + EXPIRE, DECR per release(). */
export interface RateLimitPipeline {
  incr(key: string): RateLimitPipeline;
  expire(key: string, seconds: number): RateLimitPipeline;
  exec(): Promise<[Error | null, unknown][] | null>;
}
export interface RateLimitRedis {
  multi(): RateLimitPipeline;
  decr(key: string): Promise<number>;
}

const MEMORY_MAX_BUCKETS = 50_000;

/**
 * Rate limit a finestra fissa (allineata all'epoca): Redis INCR+EXPIRE, cosi'
 * il conteggio e' condiviso tra processi. Redis giu' o lento → contatore in
 * memoria di processo (fail-open controllato, spec §5.4.2).
 */
export class RateLimitService {
  private readonly logger = new Logger('RateLimitService');
  private readonly memory = new Map<string, { window: number; count: number; expiresAt: number }>();
  private redisDown = false;

  constructor(
    private readonly redis: RateLimitRedis | null,
    private readonly now: () => number = Date.now,
    private readonly prefix = 'rl:',
    private readonly maxBuckets = MEMORY_MAX_BUCKETS,
  ) {}

  /** true se la richiesta rientra nel limite (contata), false se lo supera. */
  async hit(bucket: string, limit: number, windowSec: number): Promise<boolean> {
    return (await this.acquire(bucket, limit, windowSec)).allowed;
  }

  /**
   * Come hit(), ma il conteggio si puo' annullare con release() (una volta
   * sola, nella stessa finestra e sullo stesso contatore, Redis o memoria). Il
   * conteggio e' atomico prima dell'operazione: richieste concorrenti non
   * superano mai il limite (es. login: si conta il tentativo, si annulla se riesce).
   */
  async acquire(bucket: string, limit: number, windowSec: number): Promise<{ allowed: boolean; release(): Promise<void> }> {
    const window = Math.floor(this.now() / 1000 / windowSec);
    let released = false;
    const once = (fn: () => Promise<void> | void) => async () => {
      if (released) return;
      released = true;
      await fn();
    };
    if (this.redis) {
      const redis = this.redis;
      try {
        const key = `${this.prefix}${bucket}:${windowSec}:${window}`;
        const res = await redis.multi().incr(key).expire(key, windowSec + 1).exec();
        const count = Number(res?.[0]?.[1]);
        if (res === null || res[0]?.[0] || !Number.isFinite(count)) throw new Error('risposta MULTI non valida');
        if (this.redisDown) {
          this.redisDown = false;
          this.logger.log('Redis di nuovo disponibile per il rate limit');
        }
        const release = once(async () => {
          // La chiave e' quella della finestra del conteggio: mai un decremento su una finestra nuova.
          await redis.decr(key).catch((err: unknown) => this.logger.warn(`rilascio rate limit fallito: ${err instanceof Error ? err.message : String(err)}`));
        });
        return { allowed: count <= limit, release };
      } catch (err) {
        if (!this.redisDown) {
          this.redisDown = true;
          this.logger.warn(`Redis non disponibile, rate limit in memoria: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    const allowed = this.memoryHit(bucket, windowSec, window, limit);
    const release = once(() => {
      const e = this.memory.get(`${bucket}:${windowSec}`);
      if (e && e.window === window && e.count > 0) e.count--;
    });
    return { allowed, release };
  }

  /** Secondi fino alla fine della finestra corrente (header Retry-After). */
  retryAfter(windowSec: number): number {
    const nowSec = this.now() / 1000;
    return Math.max(1, Math.ceil((Math.floor(nowSec / windowSec) + 1) * windowSec - nowSec));
  }

  private memoryHit(bucket: string, windowSec: number, window: number, limit: number): boolean {
    const key = `${bucket}:${windowSec}`;
    let e = this.memory.get(key);
    if (!e || e.window !== window) {
      // Reinserita a ogni finestra: l'ordine della Map resta "dal meno recente".
      this.memory.delete(key);
      if (this.memory.size >= this.maxBuckets) this.evict();
      e = { window, count: 0, expiresAt: (window + 1) * windowSec * 1000 };
      this.memory.set(key, e);
    }
    e.count++;
    return e.count <= limit;
  }

  /**
   * Memoria limitata: prima le finestre scadute, poi i bucket meno recenti fino
   * al 90% del tetto (ammortizzato). Mai uno svuotamento totale, che azzererebbe
   * anche i contatori dei client attivi.
   */
  private evict(): void {
    const t = this.now();
    for (const [k, v] of this.memory) if (v.expiresAt <= t) this.memory.delete(k);
    const target = Math.floor(this.maxBuckets * 0.9);
    for (const k of this.memory.keys()) {
      if (this.memory.size <= target) break;
      this.memory.delete(k);
    }
  }
}
