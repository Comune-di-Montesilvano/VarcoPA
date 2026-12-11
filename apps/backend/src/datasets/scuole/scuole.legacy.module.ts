import { Module } from '@nestjs/common';
import { ScuoleLegacyController } from './scuole.legacy.controller.js';

/** Sensore legacy: ObservationsService e RateLimitService vengono dal SharedModule globale (solo api). */
@Module({ controllers: [ScuoleLegacyController] })
export class ScuoleLegacyModule {}
