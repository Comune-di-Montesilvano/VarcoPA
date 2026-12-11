import { Controller, Get, HttpCode, Module } from '@nestjs/common';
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
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
