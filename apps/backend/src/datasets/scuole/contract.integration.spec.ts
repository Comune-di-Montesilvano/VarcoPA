import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import { SecretBox } from '../../crypto/secret-box.js';
import { createTempDatabase } from '../../database/test-db.js';
import { ENTITIES, MIGRATIONS } from '../../database/schema.list.js';
import { createSurfaceApp } from '../../http/create-surface-app.js';
import { modulesFor } from '../../http/surface-modules.js';
import { AppSetting } from '../../settings/app-setting.entity.js';
import { AppSettingsService } from '../../settings/app-settings.service.js';
import { SharedModule } from '../../shared/shared.module.js';
import { requireTestDatabaseUrl } from '../../test-support/test-database-url.js';
import { DatasetVersionsService } from '../dataset-versions.service.js';
import { ScuoleLegacyModule } from './scuole.legacy.module.js';
import { ScuoleImportService } from './scuole-import.service.js';

/**
 * Contratto di GET /public/scuole (spec §5.3, compatibile con scuole.php) sul
 * fixture MIUR: listener pubblico reale, DB reale, risultati attesi scritti a
 * mano (ordinati per nome_scuola in ordine di byte, poi codice).
 */
const FIXTURE_EXPECTED = {
  cittaSilvan: [
    'PEEE82701A', // DON B. CICCONETTI-IC V.VERROCC.
    'PEIC828004', // I. C. I.SILONE-MONTESILVANO
    'PEEE828027', // I.C.  "TEST" MONTESILVANO - COLLE
    'PEIS00300X', // IIS "E.ALESSANDRINI" MONTESILVANO
    'PETD003016', // ITC ITT "E.ALESSANDRINI" MONTESILVANO
    'PEPS05000V', // L.SCIENTIFICO "C.D'ASCANIO" MONTESILVANO
    'PEEE83901L', // MONTESILVANO - SALINE IC RODARI
    'PEAA037107', // MONTESILVANO-"M.MARINELLI"
    'PEAA83903D', // MONTESILVANO-VIA VESTINA
    'PEEE037709', // MONTESILVANO-VILLA CANONICO
    'PEAA037051', // MONTESILVANO-VILLA VERROCCHIO
    'PEMM82601D', // S. M. DELFICO - MONTESILVANO
    'PEEE82702B', // VIA VERROTTI SUD
  ],
  istituto: 'PEIC828004',
  // Il record del fixture senza codice scuola (stesso istituto) non e' importato.
  istitutoCodici: ['PEIC828004', 'PEEE828027'],
  direttivo: ['PEIC828004', 'PEIS00300X', 'PEPS05000V'],
  provinciaBar: ['BTEE86404L', 'BTRF044013'],
  regionePiem: ['ALEE81802V', 'CNMM86602G', 'TOEE8BM045'],
  gradoInfanziaPrimoGrado: [
    'CEMM89504T', // CASTEL CAMPAGNANO S.S.CAIAZZO
    'CNMM86602G', // FOSSANO B - SS GENOLA
    'PEAA037107', // MONTESILVANO-"M.MARINELLI"
    'PEAA83903D', // MONTESILVANO-VIA VESTINA
    'PEAA037051', // MONTESILVANO-VILLA VERROCCHIO
    'PEMM82601D', // S. M. DELFICO - MONTESILVANO
    'PNMM830011', // TERZO DRUSIN
  ],
  qAlessandrini: ['PEIS00300X', 'PETD003016'],
  qCodicePeee8: ['PEEE82701A', 'PEEE828027', 'PEEE83901L', 'PEEE82702B'],
  primiTre: ['ALEE81802V', 'CTEE8AY03P', 'VREE85502P'],
};

const CONTRACT_FIELDS = [
  'label',
  'value',
  'codice_scuola',
  'nome_scuola',
  'codice_istituto_riferimento',
  'denominazione_istituto',
  'grado_istruzione',
  'comune',
  'provincia',
  'indirizzo',
  'email',
  'sede_direttivo',
];

type Scuola = Record<string, string>;

describe('contratto GET /public/scuole (fixture MIUR)', () => {
  let ds: DataSource;
  let drop: () => Promise<void>;
  let app: INestApplication;
  const get = (qs: string) => request(app.getHttpServer()).get(`/public/scuole${qs}`);
  const codici = async (qs: string) => ((await get(qs).expect(200)).body as Scuola[]).map((s) => s.codice_scuola);

  beforeAll(async () => {
    const tmp = await createTempDatabase(requireTestDatabaseUrl(), 'ctr');
    drop = tmp.drop;
    ds = await new DataSource({
      type: 'postgres',
      url: tmp.url,
      entities: ENTITIES,
      migrations: MIGRATIONS,
      synchronize: false,
    }).initialize();
    await ds.runMigrations();
    const cfg = { trustedProxyCidrs: [] as string[] } as unknown as BootstrapConfig;
    // Moduli reali del listener pubblico, come in main.ts.
    app = await createSurfaceApp('public', [SharedModule.forRoot({ config: cfg, dataSource: ds }), ...modulesFor('public').filter((m) => m !== ScuoleLegacyModule)], cfg);
  });
  afterAll(async () => {
    try {
      await app?.close();
      await ds?.destroy();
    } finally {
      await drop?.();
    }
  });

  it('nessuna versione attiva → 503 {errore} no-store', async () => {
    const res = await get('').expect(503).expect('cache-control', 'no-store');
    expect(res.body).toEqual({ errore: 'Dati non disponibili' });
  });

  describe('con il fixture importato', () => {
    beforeAll(async () => {
      const settings = new AppSettingsService(
        ds.getRepository(AppSetting),
        new SecretBox(new Map([['k1', Buffer.alloc(32, 7)]]), 'k1'),
      );
      const importer = new ScuoleImportService(ds, new DatasetVersionsService(ds), settings, { internalAllow: [] });
      // Il fixture e' un file JSON: la sorgente seminata e' l'endpoint SPARQL.
      await ds.query(`update dataset_sources set url = 'https://dati.istruzione.it/opendata/example.json' where dataset = 'scuole'`);
      const fixtureBody = readFileSync(new URL('../../common/testing/fixtures/miur-scuole.sample.json', import.meta.url));
      expect((await importer.run('manual', () => Promise.resolve(fixtureBody))).status).toBe('succeeded');
    });

    it('header cache e Vary', () =>
      get('').expect(200).expect('cache-control', 'private, max-age=3600').expect('vary', /Origin.*X-Api-Key/));

    it('parametri ignoti ignorati (form.io)', () => get('?limit=100&skip=0&sort=x&select=y').expect(200));

    it('default 200 righe: tutte le 24 valide del fixture', async () => {
      expect((await get('').expect(200)).body).toHaveLength(24);
    });

    it('limit rispettato e ordinamento prima del limit', async () => {
      expect((await get('?limit=3')).body).toHaveLength(3);
      expect(await codici('?limit=3')).toEqual(FIXTURE_EXPECTED.primiTre);
      const all = (await get('?limit=1000')).body as Scuola[];
      expect((await get('?limit=2')).body).toEqual(all.slice(0, 2));
      expect((await get('?limit=abc')).body).toHaveLength(24);
    });

    it('ogni elemento ha esattamente i campi del contratto, tutti stringhe', async () => {
      const all = (await get('?limit=1000')).body as Scuola[];
      for (const s of all) {
        expect(Object.keys(s)).toEqual(CONTRACT_FIELDS);
        for (const v of Object.values(s)) expect(typeof v).toBe('string');
      }
    });

    it('label = "nome (codice)", value = codice', async () => {
      const all = (await get('?limit=1000')).body as Scuola[];
      for (const s of all) {
        expect(s['label']).toBe(`${s['nome_scuola']} (${s['codice_scuola']})`);
        expect(s['value']).toBe(s['codice_scuola']);
      }
    });

    it('record completo come scuole.php (backslash rimossi, comune/provincia maiuscoli, grado originale)', async () => {
      const [s] = (await get('?q=PEEE828027')).body as Scuola[];
      expect(s).toEqual({
        label: 'I.C.  "TEST" MONTESILVANO - COLLE (PEEE828027)',
        value: 'PEEE828027',
        codice_scuola: 'PEEE828027',
        nome_scuola: 'I.C.  "TEST" MONTESILVANO - COLLE',
        codice_istituto_riferimento: 'PEIC828004',
        denominazione_istituto: expect.any(String),
        grado_istruzione: 'SCUOLA PRIMARIA',
        comune: 'MONTESILVANO',
        provincia: 'PESCARA',
        indirizzo: expect.any(String),
        email: expect.any(String),
        sede_direttivo: 'NO',
      });
    });

    it('citta per sottostringa case-insensitive', async () => {
      expect(await codici('?citta=silvan&limit=1000')).toEqual(FIXTURE_EXPECTED.cittaSilvan);
    });

    it('provincia per sottostringa con trim e maiuscolo', async () => {
      expect(await codici('?provincia=%20bar%20&limit=1000')).toEqual(FIXTURE_EXPECTED.provinciaBar);
    });

    it('regione per sottostringa', async () => {
      expect(await codici('?regione=piem&limit=1000')).toEqual(FIXTURE_EXPECTED.regionePiem);
    });

    it('direttivo=SI solo sedi direttivo; altri valori nessun filtro', async () => {
      expect(await codici('?direttivo=si&limit=1000')).toEqual(FIXTURE_EXPECTED.direttivo);
      expect(await codici('?direttivo=NO&limit=1000')).toHaveLength(24);
    });

    it('istituto per uguaglianza (case-insensitive), non sottostringa', async () => {
      expect(await codici(`?istituto=${FIXTURE_EXPECTED.istituto.toLowerCase()}&limit=1000`)).toEqual(
        FIXTURE_EXPECTED.istitutoCodici,
      );
      expect(await codici('?istituto=PEIC828&limit=1000')).toEqual([]);
    });

    it('grado multiplo in OR, voci con spazi', async () => {
      expect(await codici('?grado=infanzia,%20primo%20grado&limit=1000')).toEqual(FIXTURE_EXPECTED.gradoInfanziaPrimoGrado);
      const r = (await get('?grado=infanzia,primaria&limit=1000')).body as Scuola[];
      expect(r).toHaveLength(15);
      expect(r.every((s) => /INFANZIA|PRIMARIA/i.test(s['grado_istruzione']!))).toBe(true);
    });

    it('q su nome o codice, case-insensitive', async () => {
      expect(await codici('?q=alessandrini&limit=1000')).toEqual(FIXTURE_EXPECTED.qAlessandrini);
      expect(await codici('?q=peee8&limit=1000')).toEqual(FIXTURE_EXPECTED.qCodicePeee8);
    });

    it('q con caratteri SQL non rompe', async () => {
      expect((await get('?q=%27%3B%20drop').expect(200)).body).toEqual([]);
      expect((await get('?q=%25').expect(200)).body).toEqual([]);
    });

    it('filtri in AND', async () => {
      expect(await codici('?provincia=pescara&direttivo=SI&q=montesilvano&grado=liceo')).toEqual(['PEPS05000V']);
    });

    it('HEAD come GET senza body', async () => {
      const res = await request(app.getHttpServer()).head('/public/scuole').expect(200);
      expect(res.headers['cache-control']).toBe('private, max-age=3600');
      expect(res.text ?? '').toBe('');
    });
  });
});
