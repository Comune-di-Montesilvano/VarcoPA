import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Module, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import { createSurfaceApp } from '../../http/create-surface-app.js';
import { modulesFor } from '../../http/surface-modules.js';
import { ScuolePublicController } from './scuole.public.controller.js';
import { ScuolePublicModule } from './scuole.public.module.js';
import { ScuoleQueryService, type NormalizedFilter, type ScuolaResponse } from './scuole.query.js';

// Nessun DB: il servizio di query e' sostituito; la semantica SQL e' negli spec di integrazione.
const cfg = { trustedProxyCidrs: [] as string[] } as BootstrapConfig;

const ROW: ScuolaResponse = {
  label: 'SCUOLA (PEEE000001)',
  value: 'PEEE000001',
  codice_scuola: 'PEEE000001',
  nome_scuola: 'SCUOLA',
  codice_istituto_riferimento: 'PEIC000001',
  denominazione_istituto: 'IC',
  grado_istruzione: 'SCUOLA PRIMARIA',
  comune: 'MONTESILVANO',
  provincia: 'PESCARA',
  indirizzo: 'VIA ROMA 1',
  email: 'x@istruzione.it',
  sede_direttivo: 'NO',
};

class FakeQuery {
  result: ScuolaResponse[] | null | Error = [ROW];
  calls: NormalizedFilter[] = [];
  search(f: NormalizedFilter): Promise<ScuolaResponse[] | null> {
    this.calls.push(f);
    return this.result instanceof Error ? Promise.reject(this.result) : Promise.resolve(this.result);
  }
}

describe('GET /public/scuole (controller)', () => {
  let app: INestApplication;
  const fake = new FakeQuery();

  beforeAll(async () => {
    @Module({ controllers: [ScuolePublicController], providers: [{ provide: ScuoleQueryService, useValue: fake }] })
    class TestModule {}
    app = await createSurfaceApp('public', [TestModule], cfg);
  });
  afterAll(async () => {
    await app?.close();
  });
  beforeEach(() => {
    fake.result = [ROW];
    fake.calls = [];
  });

  it('nessuna versione attiva → 503 no-store, {errore}', async () => {
    fake.result = null;
    const res = await request(app.getHttpServer()).get('/public/scuole').expect(503).expect('cache-control', 'no-store');
    expect(res.body).toEqual({ errore: 'Dati non disponibili' });
    expect(res.headers['vary']).toBeUndefined();
  });

  it('header cache e Vary sulla risposta 200', async () => {
    const res = await request(app.getHttpServer())
      .get('/public/scuole')
      .expect(200)
      .expect('cache-control', 'private, max-age=3600')
      .expect('vary', /Origin.*X-Api-Key/)
      .expect('content-type', /application\/json/);
    expect(res.body).toEqual([ROW]);
  });

  it('parametri ignoti ignorati (form.io)', async () => {
    await request(app.getHttpServer()).get('/public/scuole?limit=100&skip=0&sort=x&select=y').expect(200);
    expect(fake.calls[0]).toMatchObject({ limit: 100, q: '' });
  });

  it('parametri ripetuti (array) ignorati, mai 400', async () => {
    await request(app.getHttpServer()).get('/public/scuole?provincia=PE&provincia=TE&q[]=x').expect(200);
    expect(fake.calls[0]).toMatchObject({ provincia: '', q: '' });
  });

  it('q con caratteri SQL arriva come stringa al servizio', async () => {
    await request(app.getHttpServer()).get('/public/scuole?q=%27%3B%20drop').expect(200);
    expect(fake.calls[0]?.q).toBe("'; drop");
  });

  it('filtri normalizzati passati al servizio', async () => {
    await request(app.getHttpServer())
      .get('/public/scuole?provincia=pe&citta=silvan&direttivo=si&istituto=peic828004&grado=infanzia,primaria&limit=5000')
      .expect(200);
    expect(fake.calls[0]).toEqual({
      q: '',
      provincia: 'PE',
      regione: '',
      citta: 'SILVAN',
      direttivo: true,
      istituto: 'PEIC828004',
      gradi: ['INFANZIA', 'PRIMARIA'],
      limit: 1000,
    });
  });

  it('HEAD come GET senza body', async () => {
    const res = await request(app.getHttpServer()).head('/public/scuole').expect(200).expect('cache-control', 'private, max-age=3600');
    expect(res.text ?? '').toBe('');
  });

  it('errore del DB → 503 JSON no-store, senza dettagli', async () => {
    fake.result = new Error('connection refused at 10.0.0.1');
    const res = await request(app.getHttpServer()).get('/public/scuole').expect(503).expect('cache-control', 'no-store');
    expect(res.body).toEqual({ errore: 'Dati non disponibili' });
    expect(res.text).not.toContain('10.0.0.1');
  });

  it('routing case-sensitive e strict', async () => {
    await request(app.getHttpServer()).get('/public/Scuole').expect(404);
    await request(app.getHttpServer()).get('/public/scuole/').expect(404);
  });

  it('POST non ammesso sul listener pubblico', async () => {
    await request(app.getHttpServer()).post('/public/scuole').expect(405);
  });
});

describe('registro dei moduli', () => {
  it('ScuolePublicModule montato su public e public+private, non su private/admin', () => {
    expect(modulesFor('public')).toContain(ScuolePublicModule);
    expect(modulesFor('public+private')).toContain(ScuolePublicModule);
    expect(modulesFor('private')).not.toContain(ScuolePublicModule);
    expect(modulesFor('admin')).not.toContain(ScuolePublicModule);
  });
});
