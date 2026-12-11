import type { DynamicModule, Type } from '@nestjs/common';
import { AdminApiModule } from '../admin/admin-api.module.js';
import { AdminAuthModule } from '../admin/auth/admin-auth.module.js';
import type { Role } from '../config/bootstrap-config.js';
import { ScuoleLegacyModule } from '../datasets/scuole/scuole.legacy.module.js';
import { ScuolePublicModule } from '../datasets/scuole/scuole.public.module.js';
import { HealthModule } from './health.controller.js';
import type { SurfaceAppRole } from './surface.decorator.js';

type ModuleRef = Type | DynamicModule;

/**
 * Registro dei moduli feature montati da ciascun listener. I task successivi
 * aggiungono qui i propri moduli; un modulo va solo nel ruolo dei suoi controller
 * (createSurfaceApp rifiuta l'avvio altrimenti).
 */
const SURFACE_MODULES: Record<Role, readonly ModuleRef[]> = {
  public: [HealthModule, ScuolePublicModule, ScuoleLegacyModule],
  private: [],
  // AdminAuthModule porta la guardia globale (sessione, ruolo, Origin) di ogni route admin;
  // AdminApiModule le API admin e la ValidationPipe (solo su questo listener).
  admin: [AdminAuthModule.register(), AdminApiModule.register()],
};

export function modulesFor(role: SurfaceAppRole): ModuleRef[] {
  if (role === 'public+private') return [...SURFACE_MODULES.public, ...SURFACE_MODULES.private];
  return [...SURFACE_MODULES[role]];
}
