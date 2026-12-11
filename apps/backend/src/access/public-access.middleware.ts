import { Logger } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { truncateIp } from '../http/client-ip.js';
import { messageForStatus, writeJsonError } from '../http/error.filter.js';
import { decidePublicAccess, preflightAllowed } from './access-policy.js';
import type { AccessSnapshot } from './config-cache.js';
import type { ObservationsService } from './observations.service.js';
import { parseApiKey } from './public-key.format.js';
import type { RateLimitService } from './rate-limit.service.js';

/**
 * Path sotto /public esenti da chiave e rate limit (confronto esatto,
 * case-sensitive). /public/healthz arriva con Task 16 (healthcheck del compose).
 */
export const PUBLIC_ACCESS_EXEMPT_PATHS: ReadonlySet<string> = new Set(['/public/healthz']);

export const RATE_LIMIT_WINDOW_SEC = 60;
/** Richieste al minuto per chiave verificata. */
export const RATE_LIMIT_PER_KEY = 120;
/** Richieste al minuto per IP troncato, senza chiave valida. */
export const RATE_LIMIT_PER_IP = 60;

export interface PublicAccessDeps {
  snapshot(): AccessSnapshot;
  observations: Pick<ObservationsService, 'recordRejection'>;
  rateLimit: Pick<RateLimitService, 'hit' | 'retryAfter'>;
  markUsed(keyId: string): void;
}

const logger = new Logger('PublicAccess');

function pathOf(req: Request): string {
  const url = req.originalUrl;
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

const isPublicPath = (path: string) => path === '/public' || path.startsWith('/public/');

function singleHeader(req: Request, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
}

/**
 * Accesso a /public/* (spec §5.4.2): preflight CORS, X-Api-Key con origini per
 * chiave (osservazione o obbligatoria), rate limit. Va montato dopo
 * applyHardening (req.clientIp risolto, path canonico, metodo ammesso).
 */
export function createPublicAccessMiddleware(deps: PublicAccessDeps): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const path = pathOf(req);
    if (!isPublicPath(path) || PUBLIC_ACCESS_EXEMPT_PATHS.has(path)) return next();

    const snap = deps.snapshot();
    const origin = singleHeader(req, 'origin');

    if (req.method === 'OPTIONS') {
      // Preflight: il browser non manda X-Api-Key; risponde l'unione delle origini.
      res.vary('Origin');
      if (preflightAllowed(origin, snap.allOrigins)) res.setHeader('Access-Control-Allow-Origin', origin as string);
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'X-Api-Key');
      res.setHeader('Access-Control-Max-Age', '600');
      res.status(204).end();
      return;
    }

    const raw = req.headers['x-api-key'];
    // Header ripetuto (array) o malformato: mai interpretato, chiave ignota.
    const key = typeof raw === 'string' ? parseApiKey(raw) : null;
    const record = key?.kind === 'public' ? (snap.keys.get(key.id) ?? null) : null;
    const secretOk = key !== null && record !== null ? snap.verifySecret(key.id, key.secret) : false;
    const decision = decidePublicAccess({
      mode: snap.mode,
      key,
      record,
      secretOk,
      origin,
      keyPresent: raw !== undefined,
      allOrigins: snap.allOrigins,
    });

    // Append, mai sovrascrivere: il controller aggiunge gli stessi valori.
    res.vary('Origin');
    res.vary('X-Api-Key');
    if (decision.corsOrigin !== null) res.setHeader('Access-Control-Allow-Origin', decision.corsOrigin);

    if (!decision.allow) {
      deps.observations.recordRejection(req, decision.status, decision.observe, 'public', decision.keyId);
      writeJsonError(res, decision.status, messageForStatus(decision.status));
      return;
    }
    if (decision.observe) {
      // Osservazione: servita, registrata con lo status che avrebbe avuto in modalita' obbligatoria.
      deps.observations.recordRejection(req, decision.observe === 'origin_not_allowed' ? 403 : 401, decision.observe, 'public', decision.keyId);
    }

    // Bucket per chiave solo se la chiave e' verificata (attiva, segreto giusto): un id non basta.
    const verifiedKey = decision.keyId !== null && decision.observe !== 'unknown_key' ? decision.keyId : null;
    const [bucket, limit] =
      verifiedKey !== null
        ? [`key:${verifiedKey}`, RATE_LIMIT_PER_KEY]
        : [`ip:${safeTruncate(req.clientIp)}`, RATE_LIMIT_PER_IP];

    deps.rateLimit.hit(bucket, limit, RATE_LIMIT_WINDOW_SEC).then(
      (ok) => {
        if (!ok) {
          deps.observations.recordRejection(req, 429, 'rate_limited', 'public', decision.keyId);
          res.setHeader('Retry-After', String(deps.rateLimit.retryAfter(RATE_LIMIT_WINDOW_SEC)));
          writeJsonError(res, 429, messageForStatus(429));
          return;
        }
        if (verifiedKey !== null) deps.markUsed(verifiedKey);
        next();
      },
      (err: unknown) => {
        // hit() non dovrebbe mai lanciare (fallback in memoria): se succede si serve (fail-open).
        logger.error(`rate limit non valutato: ${err instanceof Error ? err.message : String(err)}`);
        next();
      },
    );
  };
}

function safeTruncate(ip: string | undefined): string {
  try {
    return truncateIp(ip ?? '');
  } catch {
    return 'unknown';
  }
}
