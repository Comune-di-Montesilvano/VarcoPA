import { describe, it, expect, vi } from 'vitest';
import { Controller, Get, Inject, Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import request from 'supertest';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { Scope, Surface } from '../http/surface.decorator.js';
import { createSurfaceApp } from '../http/create-surface-app.js';
import { AccessRuntime } from '../access/access-runtime.js';
import { ObservationsService } from '../access/observations.service.js';
import { PublicKeysService } from '../access/public-keys.service.js';
import { AppSettingsService } from '../settings/app-settings.service.js';
import { BOOTSTRAP_CONFIG, SharedModule } from './shared.module.js';

@Surface('public')
@Controller('public/shared')
class PublicShared {
  constructor(@Inject(DataSource) private readonly ds: DataSource) {}
  @Get() get() { return { same: this.ds === fakeDs }; }
}

@Surface('admin')
@Scope('admin:read')
@Controller('api/admin/shared')
class AdminShared {
  constructor(@Inject(BOOTSTRAP_CONFIG) private readonly cfg: BootstrapConfig) {}
  @Get() get() { return { origin: this.cfg.adminOrigin }; }
}

@Module({ controllers: [PublicShared] })
class PublicFeature {}

@Module({ controllers: [AdminShared] })
class AdminFeature {}

const destroy = vi.fn();
const fakeDs = { destroy } as unknown as DataSource;
const cfg = { adminOrigin: 'https://admin.example', trustedProxyCidrs: [] as string[] } as BootstrapConfig;

describe('SharedModule', () => {
  it('la stessa istanza di DataSource e config arriva a ogni listener e chiudere un listener non la distrugge', async () => {
    const shared = SharedModule.forRoot({ config: cfg, dataSource: fakeDs });
    const pub = await createSurfaceApp('public', [shared, PublicFeature], cfg);
    const adm = await createSurfaceApp('admin', [shared, AdminFeature], cfg);
    try {
      expect(pub.get(DataSource)).toBe(fakeDs);
      expect(adm.get(DataSource)).toBe(fakeDs);
      await request(pub.getHttpServer()).get('/public/shared').expect(200, { same: true });
      await request(adm.getHttpServer()).get('/api/admin/shared').expect(200, { origin: 'https://admin.example' });
    } finally {
      await pub.close();
      await adm.close();
    }
    expect(destroy).not.toHaveBeenCalled();
  });

  it('nell\'api esporta i servizi del livello di accesso (stesse istanze per ogni listener)', async () => {
    const access = {
      settings: { tag: 'settings' },
      cache: { tag: 'cache' },
      observations: { tag: 'obs' },
      rateLimit: { tag: 'rl' },
      publicKeys: { tag: 'keys' },
    } as unknown as AccessRuntime;
    const shared = SharedModule.forRoot({ config: cfg, dataSource: fakeDs, access });
    const pub = await createSurfaceApp('public', [shared, PublicFeature], cfg);
    try {
      expect(pub.get(AccessRuntime)).toBe(access);
      expect(pub.get(PublicKeysService)).toBe(access.publicKeys);
      expect(pub.get(ObservationsService)).toBe(access.observations);
      expect(pub.get(AppSettingsService)).toBe(access.settings);
    } finally {
      await pub.close();
    }
  });
});
