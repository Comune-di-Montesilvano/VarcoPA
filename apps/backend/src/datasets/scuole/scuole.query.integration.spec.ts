import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Module } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import { createSurfaceApp } from '../../http/create-surface-app.js';
import { requireTestDatabaseUrl } from '../../test-support/test-database-url.js';
import { createTempDatabase } from '../../database/test-db.js';
import { ENTITIES, MIGRATIONS } from '../../database/schema.list.js';
import { SecretBox } from '../../crypto/secret-box.js';
import { AppSetting } from '../../settings/app-setting.entity.js';
import { AppSettingsService } from '../../settings/app-settings.service.js';
import { DatasetVersionsService } from '../dataset-versions.service.js';
import { ScuoleImportService } from './scuole-import.service.js';
import { ScuolePublicController } from './scuole.public.controller.js';
import { ScuoleQueryService, parseScuoleFilter } from './scuole.query.js';

const fixture = JSON.parse(
  readFileSync(new URL('../../common/testing/fixtures/miur-scuole.sample.json', import.meta.url), 'utf8'),
) as { '@graph': Record<string, unknown>[] };
const serve = (body: unknown) => () => Promise.resolve(Buffer.from(JSON.stringify(body)));

describe('ScuoleQueryService', () => {
  let ds: DataSource;
  let drop: () => Promise<void>;
  let versions: DatasetVersionsService;
  let importer: ScuoleImportService;
  let svc: ScuoleQueryService;
  const search = (query: Record<string, unknown>) => svc.search(parseScuoleFilter(query));
  const codici = async (query: Record<string, unknown>) => ((await search(query)) ?? []).map((s) => s.codice_scuola);

  beforeAll(async () => {
    const tmp = await createTempDatabase(requireTestDatabaseUrl(), 'qry');
    drop = tmp.drop;
    ds = await new DataSource({
      type: 'postgres',
      url: tmp.url,
      entities: ENTITIES,
      migrations: MIGRATIONS,
      synchronize: false,
    }).initialize();
    await ds.runMigrations();
    const settings = new AppSettingsService(
      ds.getRepository(AppSetting),
      new SecretBox(new Map([['k1', Buffer.alloc(32, 7)]]), 'k1'),
    );
    versions = new DatasetVersionsService(ds);
    importer = new ScuoleImportService(ds, versions, settings, { internalAllow: [] });
    // Il fixture e' un file JSON: la sorgente seminata e' l'endpoint SPARQL.
    await ds.query(`update dataset_sources set url = 'https://dati.istruzione.it/opendata/example.json' where dataset = 'scuole'`);
    svc = new ScuoleQueryService(ds, versions);
  });
  afterAll(async () => {
    try {
      await ds?.destroy();
    } finally {
      await drop?.();
    }
  });

  it('nessuna versione attiva → null', async () => {
    expect(await search({})).toBeNull();
  });

  it('database non raggiungibile: GET /public/scuole → 503 {errore} no-store, non 500', async () => {
    // Postgres irraggiungibile (porta chiusa): il pool non si connette, ogni query fallisce.
    const down = new URL(requireTestDatabaseUrl());
    down.port = '1';
    const unreachable = new DataSource({ type: 'postgres', url: down.toString(), connectTimeoutMS: 2000 });
    await expect(unreachable.initialize()).rejects.toThrow();
    await expect(unreachable.query('select 1')).rejects.toThrow();
    const deadSvc = new ScuoleQueryService(unreachable, new DatasetVersionsService(unreachable));
    @Module({ controllers: [ScuolePublicController], providers: [{ provide: ScuoleQueryService, useValue: deadSvc }] })
    class DownModule {}
    const app = await createSurfaceApp('public', [DownModule], { trustedProxyCidrs: [] as string[] } as BootstrapConfig);
    try {
      const res = await request(app.getHttpServer()).get('/public/scuole?q=a').expect(503).expect('cache-control', 'no-store');
      expect(res.body).toEqual({ errore: 'Dati non disponibili' });
    } finally {
      await app.close();
    }
  });

  describe('con il fixture importato', () => {
    beforeAll(async () => {
      // Prima versione con un nome diverso, poi quella buona: deve leggere solo l'attiva.
      const graph = fixture['@graph'];
      const old = graph.map((r) => (r['miur:CODICESCUOLA'] === 'PEIC828004' ? { ...r, 'miur:DENOMINAZIONESCUOLA': 'VECCHIO' } : r));
      expect((await importer.run('manual', serve({ '@graph': old }))).status).toBe('succeeded');
      expect((await importer.run('manual', serve(fixture))).status).toBe('succeeded');
    });

    it('legge solo la versione attiva', async () => {
      const all = (await search({ limit: '1000' }))!;
      expect(all).toHaveLength(24);
      expect(all.some((s) => s.nome_scuola === 'VECCHIO')).toBe(false);
    });

    it('limit rispettato', async () => {
      expect(await search({ limit: '3' })).toHaveLength(3);
      expect(await search({ limit: '0' })).toHaveLength(1);
    });

    it('ordina per nome (byte) poi codice, poi applica limit', async () => {
      const all = (await search({ limit: '1000' }))!;
      const names = all.map((s) => s.nome_scuola);
      const sorted = [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      expect(names).toEqual(sorted);
      expect(await search({ limit: '2' })).toEqual(all.slice(0, 2));
    });

    it('grado multiplo in OR', async () => {
      const r = (await search({ grado: 'infanzia,primaria', limit: '1000' }))!;
      expect(r.length).toBe(15);
      expect(r.every((s) => /INFANZIA|PRIMARIA/.test(s.grado_istruzione.toUpperCase()))).toBe(true);
    });

    it('q con caratteri SQL e jolly LIKE trattati come testo', async () => {
      expect(await search({ q: "'; drop table scuole; --" })).toEqual([]);
      expect(await search({ q: '%' })).toEqual([]);
      expect(await search({ q: '_' })).toEqual([]);
      expect(await search({ q: '\\' })).toEqual([]);
      expect(await codici({ q: '"E.ALESS' })).toEqual(['PEIS00300X', 'PETD003016']);
      expect((await search({ limit: '1000' }))!).toHaveLength(24);
    });

    it('versione attiva ma nessun risultato → [] (non null)', async () => {
      expect(await search({ q: 'NESSUNA SCUOLA CON QUESTO NOME' })).toEqual([]);
      expect(await search({ istituto: 'XX' })).toEqual([]);
    });

    it('grado con molte voci limitato, nessun errore', async () => {
      const many = Array.from({ length: 5000 }, () => 'INFANZIA').join(',');
      expect(await codici({ grado: many, citta: 'montesilvano' })).toEqual(['PEAA037107', 'PEAA83903D', 'PEAA037051']);
    });

    it('filtri combinati in AND', async () => {
      expect(await codici({ citta: 'montesilvano', grado: 'infanzia', q: 'villa' })).toEqual(['PEAA037051']);
    });

    it('colonne NULL restituite come stringa vuota', async () => {
      const active = (await versions.activeVersionId('scuole'))!;
      await ds.query(
        `insert into scuole (version_id, codice_scuola, nome_scuola) values ($1, 'ZZZZ000001', 'ZZZ SENZA DATI')`,
        [active],
      );
      try {
        const [s] = (await search({ q: 'ZZZZ000001' }))!;
        expect(s).toEqual({
          label: 'ZZZ SENZA DATI (ZZZZ000001)',
          value: 'ZZZZ000001',
          codice_scuola: 'ZZZZ000001',
          nome_scuola: 'ZZZ SENZA DATI',
          codice_istituto_riferimento: '',
          denominazione_istituto: '',
          grado_istruzione: '',
          comune: '',
          provincia: '',
          indirizzo: '',
          email: '',
          sede_direttivo: '',
        });
      } finally {
        await ds.query(`delete from scuole where codice_scuola = 'ZZZZ000001'`);
      }
    });
  });
});
