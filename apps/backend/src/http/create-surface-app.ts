import { Module, type DynamicModule, type INestApplication, type Type } from '@nestjs/common';
import { DiscoveryModule, DiscoveryService, NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import express, { type RequestHandler } from 'express';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { applyHardening, type RejectHook } from './hardening.js';
import { assertNoModulePaths, assertSurfaceDeclarations, type SurfaceAppRole } from './surface.decorator.js';

/** Modulo radice nuovo per ogni app: nessuno stato Nest condiviso tra listener. */
function rootModuleFor(role: SurfaceAppRole, modules: Array<Type | DynamicModule>): DynamicModule {
  @Module({})
  class SurfaceRootModule {}
  Object.defineProperty(SurfaceRootModule, 'name', { value: `SurfaceRootModule(${role})` });
  return { module: SurfaceRootModule, imports: [DiscoveryModule, ...modules] };
}

export interface SurfaceAppOptions {
  /** Notifica dei rifiuti (400, 405, 404 di routing). */
  onReject?: RejectHook;
  /** Middleware montati dopo l'hardening e prima delle route (es. accesso a /public). */
  middleware?: RequestHandler[];
}

/**
 * Crea l'app Nest di un listener: monta solo i moduli passati e rifiuta
 * l'avvio, prima di init(), se un controller non dichiara questo ruolo. Cosi'
 * nessun lifecycle hook di un modulo non ammesso viene eseguito e nessuna
 * route viene registrata.
 */
export async function createSurfaceApp(
  role: SurfaceAppRole,
  modules: Array<Type | DynamicModule>,
  cfg: BootstrapConfig,
  options: SurfaceAppOptions | RejectHook = {},
): Promise<INestApplication> {
  const { onReject, middleware = [] } = typeof options === 'function' ? { onReject: options } : options;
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
    // bodyParser: il parser con limite 64kb lo monta applyHardening, nell'ordine voluto.
    { abortOnError: false, bodyParser: false },
  );

  // Il container esiste gia' dopo create(): la verifica precede init(). In caso
  // di rifiuto l'app non viene chiusa, perche' close() eseguirebbe gli hook di
  // shutdown dei moduli non ammessi; il server HTTP non e' mai stato aperto.
  const wrappers = app.get(DiscoveryService).getControllers();
  const controllers = wrappers.map((w) => w.metatype).filter((m): m is Type => typeof m === 'function');
  assertSurfaceDeclarations(controllers, role);
  assertNoModulePaths(
    wrappers.flatMap((w) =>
      typeof w.metatype === 'function' && typeof w.host?.metatype === 'function'
        ? [{ controller: w.metatype, module: w.host.metatype }]
        : [],
    ),
  );

  try {
    applyHardening(app, role, cfg, onReject);
    for (const mw of middleware) app.use(mw);
    await app.init();
    return app;
  } catch (err) {
    await app.close();
    throw err;
  }
}
