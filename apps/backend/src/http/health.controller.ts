import { Controller, Get, Header, HttpCode, Module } from '@nestjs/common';
import { appVersion } from './app-version.js';
import { Surface } from './surface.decorator.js';

/**
 * GET /public/healthz → 204 senza body: healthcheck del compose (liveness del
 * listener pubblico). Esente da chiave, rate limit e osservazioni
 * (PUBLIC_ACCESS_EXEMPT_PATHS); non tocca DB o Redis, cosi' un guasto di una
 * dipendenza non fa riavviare il container in loop. HEAD servito da Express.
 */
@Surface('public')
@Controller('public')
export class HealthController {
  @Get('healthz')
  @HttpCode(204)
  healthz(): void {}

  /**
   * GET /public/status → versione in esercizio (monitoraggio, es. Uptime
   * Kuma). Esente come healthz; nessun dato di DB, Redis o configurazione.
   */
  @Get('status')
  @Header('Cache-Control', 'no-store')
  status(): { status: 'ok'; version: string } {
    return { status: 'ok', version: appVersion() };
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
