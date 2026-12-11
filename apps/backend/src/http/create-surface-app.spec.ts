import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import {
  Controller,
  Get,
  Injectable,
  Module,
  Post,
  type INestApplication,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { RouterModule } from '@nestjs/core';
import request from 'supertest';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { LegacyRoute, Scope, Surface, SurfaceDeclarationError, assertSurfaceDeclarations } from './surface.decorator.js';
import { createSurfaceApp } from './create-surface-app.js';

// Nessun DB: createSurfaceApp usa la configurazione solo per l'hardening (proxy fidati).
const cfg = { trustedProxyCidrs: [] as string[] } as BootstrapConfig;

@Controller('public/bare')
class Bare {
  @Get() get() { return 'x'; }
}

@Surface('public')
@Controller('public/ping')
class PublicPing {
  @Get() ping() { return { ok: true }; }
}

@Surface('public')
@Controller('public')
class PublicRootPrefix {
  @Get('healthz') health() { return ''; }
}

@Surface('public')
@Controller()
class PublicAtRoot {
  @Get('x') x() { return 'x'; }
}

@Surface('public')
@Controller(['public/a', 'other'])
class PublicMultiPath {
  @Get() x() { return 'x'; }
}

@Surface('public')
@Controller('publicity')
class PublicLookalike {
  @Get() x() { return 'x'; }
}

@Surface('public')
@LegacyRoute()
@Controller()
class Legacy {
  @Get(['scuole.php', 'api/scuole.php']) gone() { return 'gone'; }
}

@Surface('admin')
@LegacyRoute()
@Scope('admin:read')
@Controller('api/admin/legacy')
class AdminLegacy {
  @Get() x() { return 'x'; }
}

@Surface('admin')
@Scope('admin:read')
@Controller('api/admin/ping')
class AdminCtl {
  @Get() ping() { return { ok: true }; }
}

@Surface('admin')
@Controller('api/admin/noscope')
class AdminNoScope {
  @Get() x() { return 'x'; }
}

@Surface('admin')
@Controller('api/admin/methods')
class AdminMethodScopes {
  @Scope('admin:read') @Get() list() { return []; }
  @Scope('admin:write') @Post() create() { return {}; }
}

@Surface('admin')
@Scope('admin:anonymous')
@Controller('api/admin/aperto')
class AnonClass {
  @Get() x() { return 'x'; }
}

@Surface('admin')
@Controller('api/admin/aperto')
class AnonOtherHandler {
  @Scope('admin:anonymous') @Get() x() { return 'x'; }
}

// Stesso nome del controller reale ma path diverso: rifiutato.
@Surface('admin')
@Controller('api/admin/altro')
class AdminAuthController {
  @Scope('admin:anonymous') @Post('login') login() { return {}; }
}

@Surface('admin')
@Controller('api/admin/auth')
class AdminAuthLookalike {
  @Scope('admin:anonymous') @Post('login') login() { return {}; }
}

@Surface('admin')
@Controller('api/admin/partial')
class AdminPartialScopes {
  @Scope('admin:read') @Get() list() { return []; }
  @Post() create() { return {}; }
}

@Surface('private')
@Scope('private:read')
@Controller('private/ping')
class PrivateCtl {
  @Get() ping() { return { ok: true }; }
}

@Surface('private')
@Controller('private/noscope')
class PrivateNoScope {
  @Get() x() { return 'x'; }
}

/** Sottoclasse senza @Surface propria: i metadata del padre non si ereditano. */
@Controller('public/sub')
class InheritedSurface extends PublicPing {}

@Surface('public')
@LegacyRoute()
@Controller()
class LegacyOtherPath {
  @Get('scuole.php') ok() { return 'ok'; }
  @Get('other') other() { return 'x'; }
}

@Surface('public')
@LegacyRoute()
@Controller('api')
class LegacyApiPrefix {
  @Get('scuole.php') ok() { return 'ok'; }
}

@Surface('public')
@LegacyRoute()
@Controller('public')
class LegacyUnderPublic {
  @Get('scuole.php') x() { return 'x'; }
}

@Surface('public')
@LegacyRoute()
@Controller()
class LegacyCase {
  @Get('Scuole.php') x() { return 'x'; }
}

@Surface('public')
@LegacyRoute()
@Controller('scuole.php')
class LegacyNoHandlers {}

@Surface('private')
@Scope('private:read')
@Controller('internal/x')
class PrivateOutside {
  @Get() x() { return 'x'; }
}

@Surface('private')
@Scope('private:read')
@Controller('privateer')
class PrivateLookalike {
  @Get() x() { return 'x'; }
}

@Surface('private')
@Scope('private:read')
@Controller(['private/a', 'public/b'])
class PrivateMultiPath {
  @Get() x() { return 'x'; }
}

describe('assertSurfaceDeclarations', () => {
  it('controller senza @Surface → SurfaceDeclarationError', () =>
    expect(() => assertSurfaceDeclarations([Bare], 'public')).toThrow(SurfaceDeclarationError));
  it('controller admin montato su public → errore', () =>
    expect(() => assertSurfaceDeclarations([AdminCtl], 'public')).toThrow(SurfaceDeclarationError));
  it('controller public montato su admin → errore', () =>
    expect(() => assertSurfaceDeclarations([PublicPing], 'admin')).toThrow(SurfaceDeclarationError));
  it('controller admin senza @Scope → errore', () =>
    expect(() => assertSurfaceDeclarations([AdminNoScope], 'admin')).toThrow(SurfaceDeclarationError));
  it('controller private senza @Scope → errore', () =>
    expect(() => assertSurfaceDeclarations([PrivateNoScope], 'private')).toThrow(SurfaceDeclarationError));
  it('controller public fuori da /public senza @LegacyRoute → errore', () =>
    expect(() => assertSurfaceDeclarations([PublicAtRoot], 'public')).toThrow(SurfaceDeclarationError));
  it('il prefisso public/ si confronta per segmento ("publicity" no)', () =>
    expect(() => assertSurfaceDeclarations([PublicLookalike], 'public')).toThrow(SurfaceDeclarationError));
  it('ogni path di un controller multi-path deve stare sotto public/', () =>
    expect(() => assertSurfaceDeclarations([PublicMultiPath], 'public')).toThrow(SurfaceDeclarationError));
  it('@LegacyRoute ammesso solo su public', () =>
    expect(() => assertSurfaceDeclarations([AdminLegacy], 'admin')).toThrow(SurfaceDeclarationError));
  it('admin: @Scope parziale sui metodi → errore', () =>
    expect(() => assertSurfaceDeclarations([AdminPartialScopes], 'admin')).toThrow(SurfaceDeclarationError));
  it("admin:anonymous rifiutato sulla classe e fuori da AdminAuthController.login/logout", () => {
    for (const ctl of [AnonClass, AnonOtherHandler, AdminAuthController, AdminAuthLookalike]) {
      expect(() => assertSurfaceDeclarations([ctl], 'admin')).toThrow(/admin:anonymous/);
    }
  });
  it('@Scope vuoto rifiutato alla dichiarazione', () => expect(() => Scope('  ')).toThrow());
  it('accetta dichiarazioni corrette', () => {
    expect(() => assertSurfaceDeclarations([PublicPing, PublicRootPrefix, Legacy], 'public')).not.toThrow();
    expect(() => assertSurfaceDeclarations([AdminCtl, AdminMethodScopes], 'admin')).not.toThrow();
    expect(() => assertSurfaceDeclarations([PrivateCtl], 'private')).not.toThrow();
    expect(() => assertSurfaceDeclarations([PublicPing, PrivateCtl], 'public+private')).not.toThrow();
  });
  it('@Surface non ereditata da una classe padre', () =>
    expect(() => assertSurfaceDeclarations([InheritedSurface], 'public')).toThrow(SurfaceDeclarationError));
  it('@LegacyRoute: path fuori allowlist → errore', () =>
    expect(() => assertSurfaceDeclarations([LegacyOtherPath], 'public')).toThrow(SurfaceDeclarationError));
  it('@LegacyRoute: /public/scuole.php non e\' nell\'allowlist', () =>
    expect(() => assertSurfaceDeclarations([LegacyUnderPublic], 'public')).toThrow(SurfaceDeclarationError));
  it('@LegacyRoute: allowlist case-sensitive', () =>
    expect(() => assertSurfaceDeclarations([LegacyCase], 'public')).toThrow(SurfaceDeclarationError));
  it('@LegacyRoute senza handler → errore', () =>
    expect(() => assertSurfaceDeclarations([LegacyNoHandlers], 'public')).toThrow(SurfaceDeclarationError));
  it('@LegacyRoute: /api/scuole.php composto da controller + metodo ammesso', () =>
    expect(() => assertSurfaceDeclarations([LegacyApiPrefix], 'public')).not.toThrow());
  it('controller private fuori da /private → errore', () =>
    expect(() => assertSurfaceDeclarations([PrivateOutside], 'private')).toThrow(SurfaceDeclarationError));
  it('il prefisso private/ si confronta per segmento ("privateer" no)', () =>
    expect(() => assertSurfaceDeclarations([PrivateLookalike], 'private')).toThrow(SurfaceDeclarationError));
  it('ogni path di un controller private multi-path deve stare sotto private/', () =>
    expect(() => assertSurfaceDeclarations([PrivateMultiPath], 'public+private')).toThrow(SurfaceDeclarationError));
  it('public+private non accetta controller admin', () =>
    expect(() => assertSurfaceDeclarations([AdminCtl], 'public+private')).toThrow(SurfaceDeclarationError));
});

@Module({ controllers: [PublicPing, Legacy] })
class PublicTestModule {}

@Module({ controllers: [AdminCtl] })
class AdminTestModule {}

@Module({ controllers: [Bare] })
class UndeclaredModule {}

const lifecycle = {
  init: vi.fn(),
  bootstrap: vi.fn(),
  destroy: vi.fn(),
  shutdown: vi.fn(),
};

@Injectable()
class LifecycleProbe implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy, OnApplicationShutdown {
  onModuleInit() { lifecycle.init(); }
  onApplicationBootstrap() { lifecycle.bootstrap(); }
  onModuleDestroy() { lifecycle.destroy(); }
  onApplicationShutdown() { lifecycle.shutdown(); }
}

@Module({ controllers: [Bare], providers: [LifecycleProbe] })
class UndeclaredWithHooksModule {}

@Surface('public')
@Controller('public/routed')
class RoutedCtl {
  @Get() x() { return 'x'; }
}

@Module({ controllers: [RoutedCtl] })
class RoutedModule {}

describe('createSurfaceApp', () => {
  let publicApp: INestApplication;
  let adminApp: INestApplication;

  beforeAll(async () => {
    publicApp = await createSurfaceApp('public', [PublicTestModule], cfg);
    adminApp = await createSurfaceApp('admin', [AdminTestModule], cfg);
  });
  afterAll(async () => {
    await publicApp?.close();
    await adminApp?.close();
  });

  it('serve la route dichiarata', async () =>
    request(publicApp.getHttpServer()).get('/public/ping').expect(200, { ok: true }));
  it('serve la route legacy', async () => request(publicApp.getHttpServer()).get('/scuole.php').expect(200));
  it('routing case-sensitive: /PUBLIC/ping → 404', async () =>
    request(publicApp.getHttpServer()).get('/PUBLIC/ping').expect(404));
  it('routing case-sensitive anche sulla route legacy: /Scuole.php → 404', async () =>
    request(publicApp.getHttpServer()).get('/Scuole.php').expect(404));
  it('routing strict: /public/ping/ → 404', async () =>
    request(publicApp.getHttpServer()).get('/public/ping/').expect(404));
  it('route admin non esiste sul listener public', async () =>
    request(publicApp.getHttpServer()).get('/api/admin/ping').expect(404));
  it('route public non esiste sul listener admin', async () =>
    request(adminApp.getHttpServer()).get('/public/ping').expect(404));
  it('route admin servita sul listener admin, strict', async () => {
    await request(adminApp.getHttpServer()).get('/api/admin/ping').expect(200);
    await request(adminApp.getHttpServer()).get('/api/admin/ping/').expect(404);
  });
  it('nessun header X-Powered-By', async () => {
    const res = await request(publicApp.getHttpServer()).get('/public/ping');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
  it('trust proxy disabilitato', () => {
    const express = publicApp.getHttpAdapter().getInstance();
    expect(express.get('trust proxy')).toBe(false);
  });
  it('controller non dichiarato → startup rifiutato', async () =>
    expect(createSurfaceApp('public', [UndeclaredModule], cfg)).rejects.toThrow(SurfaceDeclarationError));
  it('rifiuto prima di init(): nessun lifecycle hook dei moduli eseguito', async () => {
    await expect(createSurfaceApp('public', [UndeclaredWithHooksModule], cfg)).rejects.toThrow(SurfaceDeclarationError);
    expect(lifecycle.init).not.toHaveBeenCalled();
    expect(lifecycle.bootstrap).not.toHaveBeenCalled();
    expect(lifecycle.destroy).not.toHaveBeenCalled();
    expect(lifecycle.shutdown).not.toHaveBeenCalled();
  });
  it('path di modulo da RouterModule → startup rifiutato', async () =>
    expect(
      createSurfaceApp('public', [RoutedModule, RouterModule.register([{ path: 'v1', module: RoutedModule }])], cfg),
    ).rejects.toThrow(SurfaceDeclarationError));
  it('controller di altro ruolo → startup rifiutato', async () =>
    expect(createSurfaceApp('public', [AdminTestModule], cfg)).rejects.toThrow(SurfaceDeclarationError));
});
