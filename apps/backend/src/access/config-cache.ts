import { randomBytes } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { hmacSha384, timingSafeEqualStr } from '../crypto/hmac.js';
import type { SecretBox } from '../crypto/secret-box.js';
import type { AppSettingsService } from '../settings/app-settings.service.js';
import type { AccessMode } from './access-policy.js';
import { ACCESS_CHANGED_CHANNEL, type PublicKeyRecord } from './public-keys.service.js';

/** Anche un cambio di impostazioni (public.accessMode) fa rileggere la configurazione. */
export const SETTINGS_CHANGED_CHANNEL = 'settings:changed';
const REFRESH_INTERVAL_MS = 30_000;

/** Fotografia immutabile di cio' che serve a decidere senza andare sul DB. */
export interface AccessSnapshot {
  readonly mode: AccessMode;
  /** Chiavi note (anche revocate), per id. */
  readonly keys: ReadonlyMap<string, PublicKeyRecord>;
  /** Unione delle origini delle chiavi attive (preflight e header CORS). */
  readonly allOrigins: ReadonlySet<string>;
  /** Confronto a tempo costante del segreto presentato con quello della chiave attiva. */
  verifySecret(id: string, secret: string): boolean;
}

export interface LoadedKey {
  record: PublicKeyRecord;
  /** Solo per le chiavi attive; null se non decifrabile. */
  secret: string | null;
}

export interface AccessConfigSource {
  load(): Promise<{ mode: AccessMode; keys: LoadedKey[] }>;
}

/** Sottoinsieme di un client ioredis in modalita' subscriber. */
export interface AccessSubscriber {
  subscribe(...channels: string[]): Promise<unknown>;
  unsubscribe(...channels: string[]): Promise<unknown>;
  on(event: 'message', listener: (channel: string, message: string) => void): unknown;
}

// Chiave di processo: in memoria resta solo l'HMAC del segreto, mai il segreto in chiaro.
const DIGEST_KEY = randomBytes(48);
const digest = (secret: string) => hmacSha384(DIGEST_KEY, secret).toString('base64');

function buildSnapshot(mode: AccessMode, loaded: LoadedKey[]): AccessSnapshot {
  const keys = new Map<string, PublicKeyRecord>();
  const digests = new Map<string, string>();
  const allOrigins = new Set<string>();
  for (const { record, secret } of loaded) {
    keys.set(record.id, Object.freeze({ ...record, origins: Object.freeze([...record.origins]) as string[] }));
    if (record.status !== 'active' || secret === null) continue;
    digests.set(record.id, digest(secret));
    for (const o of record.origins) allOrigins.add(o);
  }
  // Id ignoto: confronto comunque eseguito, cosi' il tempo non dice se l'id esiste.
  const dummy = digest(randomBytes(32).toString('base64url'));
  return Object.freeze({
    mode,
    keys,
    allOrigins,
    verifySecret: (id: string, secret: string) => {
      const expected = digests.get(id);
      const ok = timingSafeEqualStr(digest(secret), expected ?? dummy);
      return ok && expected !== undefined;
    },
  });
}

const EMPTY: AccessSnapshot = buildSnapshot('observe', []);

/**
 * Cache di processo della configurazione di accesso: rilettura dal DB ogni 30 s
 * e a ogni evento Redis access:changed / settings:changed. Se la rilettura
 * fallisce resta l'ultima copia (fail-open controllato, spec §5.4.2).
 */
export class ConfigCache {
  private readonly logger = new Logger('ConfigCache');
  private current: AccessSnapshot = EMPTY;
  private refreshing: Promise<void> | null = null;
  private pending = false;
  private timer: NodeJS.Timeout | undefined;
  private subscriber: AccessSubscriber | null = null;

  constructor(private readonly source: AccessConfigSource) {}

  snapshot(): AccessSnapshot {
    return this.current;
  }

  /** Rilettura serializzata; una richiesta durante una rilettura ne accoda una sola. Non lancia mai. */
  refresh(): Promise<void> {
    if (this.refreshing) {
      this.pending = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      do {
        this.pending = false;
        try {
          const { mode, keys } = await this.source.load();
          this.current = buildSnapshot(mode, keys);
        } catch (err) {
          this.logger.error(`configurazione di accesso non riletta, resta l'ultima: ${err instanceof Error ? err.message : String(err)}`);
        }
      } while (this.pending);
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  /**
   * Prima lettura (lancia se fallisce: mai servire in observe un'installazione
   * configurata in enforce), timer di 30 s e iscrizione agli eventi. L'iscrizione
   * non e' attesa: con Redis giu' l'avvio non si blocca; ioredis la ripete alla
   * riconnessione e il refresh su 'ready' recupera gli eventi persi.
   */
  async start(subscriber: AccessSubscriber | null): Promise<void> {
    const { mode, keys } = await this.source.load();
    this.current = buildSnapshot(mode, keys);
    this.timer = setInterval(() => void this.refresh(), REFRESH_INTERVAL_MS);
    this.timer.unref();
    if (!subscriber) return;
    this.subscriber = subscriber;
    subscriber.on('message', (channel) => {
      if (channel === ACCESS_CHANGED_CHANNEL || channel === SETTINGS_CHANGED_CHANNEL) void this.refresh();
    });
    subscriber
      .subscribe(ACCESS_CHANGED_CHANNEL, SETTINGS_CHANGED_CHANNEL)
      .catch((err: unknown) => this.logger.warn(`iscrizione a ${ACCESS_CHANGED_CHANNEL} fallita: ${err instanceof Error ? err.message : String(err)}`));
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    // Non atteso: con Redis giu' l'unsubscribe resterebbe in coda; la connessione viene chiusa subito dopo.
    this.subscriber?.unsubscribe(ACCESS_CHANGED_CHANNEL, SETTINGS_CHANGED_CHANNEL).catch(() => undefined);
    await this.refreshing;
  }
}

const decryptLogger = new Logger('AccessConfigSource');

/** Sorgente reale: public_keys + public.accessMode; i segreti sono decifrati e subito ridotti a HMAC. */
export function dbAccessConfigSource(ds: DataSource, secretBox: SecretBox, settings: AppSettingsService): AccessConfigSource {
  return {
    async load() {
      const raw = await settings.get<unknown>('public.accessMode');
      const mode: AccessMode = raw === 'enforce' ? 'enforce' : 'observe';
      const rows = (await ds.query(
        'select id, name, origins, allow_server, status, secret_enc from public_keys',
      )) as { id: string; name: string; origins: string[]; allow_server: boolean; status: 'active' | 'revoked'; secret_enc: string }[];
      const keys = rows.map((r): LoadedKey => {
        const record: PublicKeyRecord = { id: r.id, name: r.name, origins: r.origins, allowServer: r.allow_server, status: r.status };
        if (r.status !== 'active') return { record, secret: null };
        try {
          return { record, secret: secretBox.decrypt(r.secret_enc, { table: 'public_keys', recordId: r.id, field: 'secret_enc' }) };
        } catch {
          // Mai il valore cifrato nel log: solo l'id. La chiave resta inutilizzabile (fail-closed).
          decryptLogger.error(`segreto della chiave ${r.id} non decifrabile: chiave ignorata`);
          return { record, secret: null };
        }
      });
      return { mode, keys };
    },
  };
}
