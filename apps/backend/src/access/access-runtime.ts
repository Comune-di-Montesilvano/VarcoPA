import { Logger } from '@nestjs/common';
import type { RequestHandler } from 'express';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { BootstrapConfig, Role } from '../config/bootstrap-config.js';
import { SecretBox } from '../crypto/secret-box.js';
import type { RejectHook } from '../http/error.filter.js';
import type { SurfaceAppRole } from '../http/surface.decorator.js';
import { AppSetting } from '../settings/app-setting.entity.js';
import { AppSettingsService } from '../settings/app-settings.service.js';
import { ConfigCache, dbAccessConfigSource, type AccessSubscriber } from './config-cache.js';
import { ObservationsService, type ObservationsDb } from './observations.service.js';
import { createPublicAccessMiddleware } from './public-access.middleware.js';
import { PublicKeysService, type AccessPublisher } from './public-keys.service.js';
import { RateLimitService, type RateLimitRedis } from './rate-limit.service.js';

/** Superficie registrata per un listener: la porta unica v1 e' il listener pubblico. */
export function surfaceOf(role: SurfaceAppRole): Role {
  return role === 'public+private' ? 'public' : role;
}

export interface AccessRuntimeDeps {
  dataSource: DataSource;
  secretBox: SecretBox;
  /** Client comandi (rate limit, publish); null = solo memoria. */
  redis: (RateLimitRedis & AccessPublisher) | null;
  subscriber: AccessSubscriber | null;
  /** Chiusura delle connessioni Redis, se create dal runtime. */
  closeRedis?: () => Promise<void>;
}

/**
 * Livello di accesso del processo api, unico per tutti i listener: cache della
 * configurazione, osservazioni, rate limit e chiavi pubbliche condivisi.
 */
export class AccessRuntime {
  readonly settings: AppSettingsService;
  readonly cache: ConfigCache;
  readonly observations: ObservationsService;
  readonly rateLimit: RateLimitService;
  readonly publicKeys: PublicKeysService;
  private closing: Promise<void> | undefined;

  constructor(private readonly deps: AccessRuntimeDeps) {
    const ds = deps.dataSource;
    this.settings = new AppSettingsService(ds.getRepository(AppSetting), deps.secretBox);
    this.cache = new ConfigCache(dbAccessConfigSource(ds, deps.secretBox, this.settings));
    this.observations = new ObservationsService(ds as unknown as ObservationsDb);
    this.rateLimit = new RateLimitService(deps.redis);
    this.publicKeys = new PublicKeysService(ds, deps.secretBox, deps.redis);
  }

  /** Hook onReject di applyHardening per il listener dato (400, 405, 404 di routing). */
  onReject(role: SurfaceAppRole): RejectHook {
    const surface = surfaceOf(role);
    return (req, status, kind) => this.observations.recordRejection(req, status, kind, surface);
  }

  /**
   * Pubblicazione best-effort su Redis (es. access:changed, settings:changed):
   * senza Redis le cache si riallineano comunque con il refresh periodico.
   */
  async publish(channel: string, message: string): Promise<void> {
    if (!this.deps.redis) return;
    try {
      await this.deps.redis.publish(channel, message);
    } catch (err) {
      new Logger('AccessRuntime').warn(`${channel} non pubblicato: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Middleware chiavi/CORS/rate limit, solo per i listener che servono /public. */
  publicMiddleware(): RequestHandler {
    return createPublicAccessMiddleware({
      snapshot: () => this.cache.snapshot(),
      observations: this.observations,
      rateLimit: this.rateLimit,
      markUsed: (id) => this.publicKeys.markUsed(id),
    });
  }

  async start(): Promise<void> {
    await this.cache.start(this.deps.subscriber);
    this.observations.start();
  }

  /** Da chiamare dopo la chiusura dei listener e prima del pool DB: scrive le osservazioni rimaste. */
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      await Promise.allSettled([this.cache.stop(), this.observations.stop()]);
      await this.deps.closeRedis?.();
    })());
  }
}

const QUIT_TIMEOUT_MS = 1000;

/** QUIT con tetto di tempo: con Redis giu' il comando resterebbe in coda, si chiude il socket. */
export async function quitBounded(client: Pick<Redis, 'quit' | 'disconnect'>, timeoutMs = QUIT_TIMEOUT_MS): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((ok) => (timer = setTimeout(() => ok('timeout'), timeoutMs)));
  try {
    const r = await Promise.race([client.quit().catch(() => 'failed' as const), timeout]);
    if (r !== 'OK') client.disconnect();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Connessioni Redis dell'api. Il client comandi non accoda mai (enableOfflineQueue
 * false, timeout breve): con Redis giu' il rate limit passa subito alla memoria.
 */
export function createAccessRuntime(cfg: BootstrapConfig, dataSource: DataSource): AccessRuntime {
  const logger = new Logger('Redis');
  const redis = new Redis(cfg.redisUrl, { enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 250 });
  const subscriber = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  redis.on('error', (err: Error) => logger.error(`connessione comandi: ${err.message}`));
  subscriber.on('error', (err: Error) => logger.error(`connessione subscriber: ${err.message}`));
  const runtime = new AccessRuntime({
    dataSource,
    secretBox: new SecretBox(cfg.encryption.keys, cfg.encryption.activeKid),
    redis,
    subscriber,
    closeRedis: () => Promise.all([quitBounded(redis), quitBounded(subscriber)]).then(() => undefined),
  });
  // Eventi persi durante un'interruzione: alla riconnessione si rilegge comunque.
  subscriber.on('ready', () => void runtime.cache.refresh());
  return runtime;
}
