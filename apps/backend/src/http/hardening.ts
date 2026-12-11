import type { INestApplication } from '@nestjs/common';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { BootstrapConfig, Role } from '../config/bootstrap-config.js';
import { resolveClientIp } from './client-ip.js';
import { JsonErrorFilter, messageForStatus, notifyReject, setSecurityHeaders, writeJsonError, type RejectHook } from './error.filter.js';
import { isCanonicalRequestTarget } from './request-target.js';
import { LEGACY_ROUTE_PATHS } from './surface.decorator.js';

export type { RejectHook } from './error.filter.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** IP del client risolto da applyHardening (spec §5.4.5); mai memorizzarlo non troncato. */
      clientIp?: string;
    }
  }
}

const BODY_LIMIT = '64kb';
const PUBLIC_METHODS: readonly string[] = ['GET', 'HEAD', 'OPTIONS'];
const OTHER_METHODS: readonly string[] = ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'];

/**
 * Metodi ammessi per listener. public+private (porta unica, v1) segue la
 * regola di public: in v1 non esistono route private; prima della prima route
 * privata con metodi di scrittura le porte vanno separate (spec §5.1).
 */
function allowedMethods(role: Role | 'public+private'): readonly string[] {
  return role === 'public' || role === 'public+private' ? PUBLIC_METHODS : OTHER_METHODS;
}

/** Path della request-target grezza, senza query string (confronto esatto). */
function pathOf(originalUrl: string): string {
  const q = originalUrl.indexOf('?');
  return q === -1 ? originalUrl : originalUrl.slice(0, q);
}

/**
 * Hardening di ogni listener, da chiamare prima di init() (i middleware
 * precedono cosi' tutte le route). Ordine: req.clientIp → request-target
 * (400) → metodi (405) → body limit 64kb → header di sicurezza.
 * onReject e' chiamato su 400 di path, 405 e 404 finale di routing.
 */
export function applyHardening(
  app: INestApplication,
  role: Role | 'public+private',
  cfg: BootstrapConfig,
  onReject?: RejectHook,
): void {
  const methods = allowedMethods(role);
  const allowHeader = methods.join(', ');
  const trusted = cfg.trustedProxyCidrs;

  app.use((req: Request, _res: Response, next: NextFunction) => {
    // Primo: ogni rifiuto notificato a onReject ha gia' req.clientIp.
    // Socket gia' chiuso: nessun peer; 0.0.0.0 tiene valido l'input di truncateIp.
    const xff = req.headers['x-forwarded-for'];
    req.clientIp = resolveClientIp(
      req.socket.remoteAddress ?? '0.0.0.0',
      Array.isArray(xff) ? xff.join(',') : xff,
      trusted,
    );
    next();
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    // originalUrl e' la request-target grezza di Node: nessuna decodifica prima di qui.
    if (!isCanonicalRequestTarget(req.originalUrl)) {
      notifyReject(onReject, req, 400, 'bad_path');
      writeJsonError(res, 400, messageForStatus(400));
      return;
    }
    next();
  });

  const servesLegacy = role === 'public' || role === 'public+private';
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!methods.includes(req.method)) {
      // Il vecchio scuole.php: anche un metodo non ammesso e' una chiamata legacy
      // (spec §5.3, "ogni chiamata viene registrata"), riconoscibile dallo status 405.
      const legacy = servesLegacy && LEGACY_ROUTE_PATHS.includes(pathOf(req.originalUrl));
      notifyReject(onReject, req, 405, legacy ? 'legacy' : 'method_not_allowed');
      if (legacy) res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Allow', allowHeader);
      writeJsonError(res, 405, messageForStatus(405));
      return;
    }
    next();
  });

  // Gli errori del parser (413, JSON malformato) arrivano al filtro globale
  // tramite l'error handler che Nest registra in init().
  app.use(express.json({ limit: BODY_LIMIT }));
  app.use(express.urlencoded({ extended: false, limit: BODY_LIMIT }));

  app.use((_req: Request, res: Response, next: NextFunction) => {
    setSecurityHeaders(res);
    next();
  });

  app.useGlobalFilters(new JsonErrorFilter(onReject));
}
