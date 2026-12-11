import { Controller, Get, Inject, Logger, Options, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { RATE_LIMIT_PER_IP, RATE_LIMIT_WINDOW_SEC } from '../../access/public-access.middleware.js';
import { ObservationsService } from '../../access/observations.service.js';
import { RateLimitService } from '../../access/rate-limit.service.js';
import { truncateIp } from '../../http/client-ip.js';
import { messageForStatus, writeJsonError } from '../../http/error.filter.js';
import { LegacyRoute, Surface } from '../../http/surface.decorator.js';

export const LEGACY_GONE_MESSAGE = 'Endpoint dismesso: usare /public/scuole con X-Api-Key';

const logger = new Logger('ScuoleLegacy');

function safeTruncate(ip: string | undefined): string {
  try {
    return truncateIp(ip ?? '');
  } catch {
    return 'unknown';
  }
}

/**
 * Sensore del vecchio scuole.php (spec §5.3): non serve mai dati e non tocca il
 * DB. Risponde sempre 410 e registra ogni chiamante (origine CORS, referer, IP
 * troncato, UA) per individuare i client non ancora migrati. Fuori da
 * /public/*: il middleware chiavi non lo vede; il rate limit e' per IP (60/min,
 * bucket separato da quello di /public). Query string mai registrata.
 */
@Surface('public')
@LegacyRoute()
@Controller()
export class ScuoleLegacyController {
  constructor(
    @Inject(ObservationsService) private readonly observations: ObservationsService,
    @Inject(RateLimitService) private readonly rateLimit: RateLimitService,
  ) {}

  /** HEAD e' servito da Express come GET senza body. */
  @Get(['scuole.php', 'api/scuole.php'])
  async gone(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!(await this.admit(req, res))) return;
    this.observations.recordRejection(req, 410, 'legacy', 'public');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Deprecation', 'true');
    res.setHeader('Link', '</public/scuole>; rel="successor-version"');
    res.status(410).json({ errore: LEGACY_GONE_MESSAGE });
  }

  @Options(['scuole.php', 'api/scuole.php'])
  async preflight(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!(await this.admit(req, res))) return;
    this.observations.recordRejection(req, 204, 'legacy', 'public');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.status(204).end();
  }

  /** GET, HEAD e OPTIONS condividono lo stesso bucket 60/min per IP. Rate limit per IP troncato; oltre il tetto 429 registrato come rate_limited (non come legacy). */
  private async admit(req: Request, res: Response): Promise<boolean> {
    let ok = true;
    try {
      ok = await this.rateLimit.hit(`legacy:ip:${safeTruncate(req.clientIp)}`, RATE_LIMIT_PER_IP, RATE_LIMIT_WINDOW_SEC);
    } catch (err) {
      // hit() ha un fallback in memoria: se lancia comunque, si risponde (fail-open).
      logger.error(`rate limit non valutato: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (ok) return true;
    this.observations.recordRejection(req, 429, 'rate_limited', 'public');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Retry-After', String(this.rateLimit.retryAfter(RATE_LIMIT_WINDOW_SEC)));
    writeJsonError(res, 429, messageForStatus(429));
    return false;
  }
}
