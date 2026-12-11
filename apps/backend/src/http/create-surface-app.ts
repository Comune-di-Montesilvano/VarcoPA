import { Module, type DynamicModule, type INestApplication, type Type } from '@nestjs/common';
import { DiscoveryModule, DiscoveryService, NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { assertSurfaceDeclarations, type SurfaceAppRole } from './surface.decorator.js';

/** Modulo radice nuovo per ogni app: nessuno stato Nest condiviso tra listener. */
function rootModuleFor(role: SurfaceAppRole, modules: Array<Type | DynamicModule>): DynamicModule {
  @Module({})
  class SurfaceRootModule {}
  Object.defineProperty(SurfaceRootModule, 'name', { value: `SurfaceRootModule(${role})` });
  return { module: SurfaceRootModule, imports: [DiscoveryModule, ...modules] };
}

/**
 * Crea l'app Nest di un listener: monta solo i moduli passati e, dopo init(),
 * rifiuta l'avvio se un controller registrato non dichiara questo ruolo.
 */
export async function createSurfaceApp(
  role: SurfaceAppRole,
  modules: Array<Type | DynamicModule>,
  _cfg: BootstrapConfig,
): Promise<INestApplication> {
  // Express 5 legge "case sensitive routing" e "strict routing" solo quando crea
  // il router, al primo use(): ExpressAdapter lo fa nel costruttore, quindi le
  // impostazioni vanno applicate a un'istanza nostra prima di passarla all'adapter.
  const server = express();
  server.set('case sensitive routing', true);
  server.set('strict routing', true);
  server.disable('x-powered-by');
  server.set('trust proxy', false);

  const app = await NestFactory.create<NestExpressApplication>(
    rootModuleFor(role, modules),
    new ExpressAdapter(server),
    { abortOnError: false },
  );
  try {
    // HOOK(Task 6): applyHardening(app, role, cfg, onReject) va chiamato qui, prima di init().

    await app.init();

    const controllers = app
      .get(DiscoveryService)
      .getControllers()
      .map((w) => w.metatype)
      .filter((m): m is Type => typeof m === 'function');
    assertSurfaceDeclarations(controllers, role);
    return app;
  } catch (err) {
    await app.close();
    throw err;
  }
}
