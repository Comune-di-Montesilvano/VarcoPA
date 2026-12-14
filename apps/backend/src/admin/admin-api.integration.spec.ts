import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AccessRuntime } from '../access/access-runtime.js';
import { dayOf } from '../access/observations.service.js';
import {
  ACCESS_CHANGED_CHANNEL,
  PublicKeyInputError,
  PublicKeyNotFoundError,
  PublicKeyRevokedError,
  PublicKeysService,
} from '../access/public-keys.service.js';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { SecretBox } from '../crypto/secret-box.js';
import { createTempDatabase } from '../database/test-db.js';
import { ENTITIES, MIGRATIONS } from '../database/schema.list.js';
import { IMPORT_JOB_OPTIONS, MANUAL_IMPORT_JOB_ID, MANUAL_IMPORT_JOB_OPTIONS, SETTINGS_CHANGED_CHANNEL } from '../datasets/import-queue.js';
import { createSurfaceApp } from '../http/create-surface-app.js';
import { SharedModule } from '../shared/shared.module.js';
import { requireTestDatabaseUrl } from '../test-support/test-database-url.js';
import { AdminApiModule, type AdminImportQueue } from './admin-api.module.js';
import { AdminAuthModule } from './auth/admin-auth.module.js';

const ADMIN_ORIGIN = 'https://admin.varcopa.example';
const SITE = 'https://www.comune.example';
const SEED_URL = 'https://dati.istruzione.it/opendata/opendata/catalogo/elements1/SCUANAGRAFESTAT20262720260901.json';

const cfg = {
  nodeEnv: 'test',
  adminOrigin: ADMIN_ORIGIN,
  sessionKey: Buffer.alloc(48, 3),
  trustedProxyCidrs: ['127.0.0.0/8', '::1/128'],
  egressInternalAllow: ['192.168.50.0/24'],
  ldap: { url: 'mock', mock: true, bindDn: '', bindPassword: '', baseDn: '', groupRoles: {}, caFile: null, userDomain: null },
} as unknown as BootstrapConfig;

const valid = { url: 'https://dati.example.it/scuole.json', cron: '0 4 * * *', enabled: false, minRatio: 0.8 };

interface Added {
  name: string;
  data: unknown;
  opts: unknown;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => dayOf(Date.now() - n * DAY_MS);

describe('API admin (Postgres, LDAP mock)', () => {
  let ds: DataSource;
  let drop: () => Promise<void>;
  let runtime: AccessRuntime;
  let app: INestApplication;
  let added: Added[];
  let published: [string, string][];
  let ipSeq = 0;
  let ip: string;

  const http = () => request(app.getHttpServer());
  const cookieOf = (res: request.Response): string => {
    const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
    return (raw?.[0] ?? '').split(';')[0] ?? '';
  };
  type Agent = ReturnType<typeof agentFor>;
  const agentFor = (cookie: string) => ({
    get: (path: string) => http().get(path).set('Cookie', cookie).set('X-Forwarded-For', ip),
    post: (path: string) => http().post(path).set('Cookie', cookie).set('X-Forwarded-For', ip).set('Origin', ADMIN_ORIGIN),
    put: (path: string) => http().put(path).set('Cookie', cookie).set('X-Forwarded-For', ip).set('Origin', ADMIN_ORIGIN),
    patch: (path: string) => http().patch(path).set('Cookie', cookie).set('X-Forwarded-For', ip).set('Origin', ADMIN_ORIGIN),
  });
  const login = async (role: 'admin' | 'viewer'): Promise<Agent> => {
    const res = await http()
      .post('/api/admin/auth/login')
      .set('X-Forwarded-For', ip)
      .set('Origin', ADMIN_ORIGIN)
      .send({ username: role, password: role })
      .expect(200);
    return agentFor(cookieOf(res));
  };
  let admin: Agent;
  let viewer: Agent;

  const lastAudit = async () =>
    ((await ds.query('select actor, action, target, before, after from admin_audit order by id desc limit 1')) as {
      actor: string;
      action: string;
      target: string;
      before: unknown;
      after: unknown;
    }[])[0];
  const insertVersion = async (status: string, opts: { rows?: number; activatedDaysAgo?: number; active?: boolean } = {}) => {
    const rows = (await ds.query(
      `insert into dataset_versions (dataset, status, row_count, activated_at, created_at)
       values ('scuole', $1, $2, $3, now() - interval '1 second' * $4) returning id`,
      [
        status,
        opts.rows ?? 10,
        opts.activatedDaysAgo === undefined ? null : new Date(Date.now() - opts.activatedDaysAgo * DAY_MS),
        opts.activatedDaysAgo ?? 0,
      ],
    )) as { id: string }[];
    const id = rows[0]!.id;
    if (opts.active) await ds.query(`insert into dataset_active (dataset, version_id) values ('scuole', $1)`, [id]);
    return id;
  };
  const ageActiveVersion = async (days: number) => insertVersion('active', { active: true, activatedDaysAgo: days });
  const insertObservation = async (o: { day: string; kind?: string; surface?: string; status?: number; origin?: string; count?: number; ip?: string; ua?: string }) =>
    ds.query(
      `insert into access_observations (surface, kind, status, origin, ip_trunc, path, day, count, first_seen, last_seen, user_agent)
       values ($1, $2, $3, $4, $5, '/public/scuole', $6, $7, $6::date, $6::date + interval '1 hour', $8)`,
      [o.surface ?? 'public', o.kind ?? 'no_key', o.status ?? 401, o.origin ?? '', o.ip ?? '10.1.2.0', o.day, o.count ?? 1, o.ua ?? ''],
    );

  beforeAll(async () => {
    const tmp = await createTempDatabase(requireTestDatabaseUrl(), 'admapi');
    drop = tmp.drop;
    ds = await new DataSource({ type: 'postgres', url: tmp.url, entities: ENTITIES, migrations: MIGRATIONS, synchronize: false }).initialize();
    await ds.runMigrations();
  });
  afterAll(async () => {
    try {
      await ds?.destroy();
    } finally {
      await drop?.();
    }
  });

  beforeEach(async () => {
    ip = `10.0.${++ipSeq}.7`;
    for (const t of ['access_observations', 'admin_audit', 'public_keys', 'import_runs', 'dataset_active', 'scuole', 'dataset_versions', 'app_settings']) {
      await ds.query(`delete from ${t}`);
    }
    await ds.query(`update dataset_sources set url = $1, cron = '0 3 * * *', enabled = true, min_ratio = 0.9 where dataset = 'scuole'`, [SEED_URL]);
    added = [];
    published = [];
    const queue: AdminImportQueue = {
      // Come BullMQ: un jobId gia' presente restituisce il job esistente.
      add: (name, data, opts) => {
        const jobId = (opts as { jobId?: string }).jobId;
        if (jobId !== undefined && added.some((a) => (a.opts as { jobId?: string }).jobId === jobId)) return Promise.resolve({ id: jobId });
        added.push({ name, data, opts });
        return Promise.resolve({ id: jobId ?? `job-${added.length}` });
      },
    };
    runtime = new AccessRuntime({
      dataSource: ds,
      secretBox: new SecretBox(new Map([['k1', Buffer.alloc(32, 9)]]), 'k1'),
      redis: null,
      subscriber: null,
    });
    await runtime.start();
    app = await createSurfaceApp(
      'admin',
      [
        SharedModule.forRoot({ config: cfg, dataSource: ds, access: runtime }),
        AdminAuthModule.register({ loginFailureFloorMs: 0 }),
        AdminApiModule.register({
          importQueue: () => queue,
          publisher: {
            publish: (channel, message) => {
              published.push([channel, message]);
              return Promise.resolve(1);
            },
          },
        }),
      ],
      cfg,
      { onReject: runtime.onReject('admin') },
    );
    admin = await login('admin');
    viewer = await login('viewer');
  });
  afterEach(async () => {
    await app?.close();
    await runtime?.close();
  });

  describe('sorgenti', () => {
    it('GET elenca le sorgenti (anche al viewer), no-store', async () => {
      const res = await viewer.get('/api/admin/sources').expect(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual([{ dataset: 'scuole', url: SEED_URL, cron: '0 3 * * *', enabled: true, minRatio: 0.9 }]);
    });

    it('PUT source con http:// → 400', async () => {
      const res = await admin.put('/api/admin/sources/scuole').send({ ...valid, url: 'http://x' }).expect(400);
      expect(res.body.errore).toMatch(/https/);
    });

    it('PUT con IP interno → 400, salvo internalAllow', async () => {
      await admin.put('/api/admin/sources/scuole').send({ ...valid, url: 'https://10.0.0.1/x.json' }).expect(400);
      await admin.put('/api/admin/sources/scuole').send({ ...valid, url: 'https://192.168.50.4/x.json' }).expect(200);
    });

    it('PUT source valida → audit con before/after e settings:changed', async () => {
      const res = await admin.put('/api/admin/sources/scuole').send(valid).expect(200);
      expect(res.body).toEqual({ dataset: 'scuole', ...valid });
      expect(await lastAudit()).toMatchObject({
        actor: 'admin',
        action: 'sources.update',
        target: 'scuole',
        before: { url: SEED_URL, cron: '0 3 * * *', enabled: true, minRatio: 0.9 },
        after: valid,
      });
      expect(published).toContainEqual([SETTINGS_CHANGED_CHANNEL, 'dataset_sources']);
      expect((await viewer.get('/api/admin/sources').expect(200)).body[0]).toMatchObject(valid);
    });

    it.each([
      ['cron troppo frequente', { cron: '*/5 * * * *' }],
      ['cron non valido', { cron: 'mai' }],
      ['minRatio > 1', { minRatio: 1.5 }],
      ['minRatio < 0', { minRatio: -0.1 }],
      ['enabled non booleano', { enabled: 'si' }],
      ['campo sconosciuto', { extra: 1 }],
    ])('PUT con %s → 400', async (_n, patch) => {
      await admin.put('/api/admin/sources/scuole').send({ ...valid, ...patch }).expect(400);
    });

    it('PUT senza campi → 400; dataset sconosciuto → 404; viewer → 403', async () => {
      await admin.put('/api/admin/sources/scuole').send({}).expect(400);
      await admin.put('/api/admin/sources/altro').send(valid).expect(404);
      await viewer.put('/api/admin/sources/scuole').send(valid).expect(403);
    });

    it('un body non valido e\' registrato come osservazione admin bad_request', async () => {
      await admin.put('/api/admin/sources/scuole').send({ ...valid, extra: 1 }).expect(400);
      await runtime.observations.flush();
      const rows = (await ds.query(`select surface, kind, status from access_observations`)) as unknown[];
      expect(rows).toContainEqual({ surface: 'admin', kind: 'bad_request', status: 400 });
    });
  });

  describe('import', () => {
    it('POST run accoda il job manuale → 202 con id, audit', async () => {
      const res = await admin.post('/api/admin/imports/scuole/run').expect(202);
      expect(res.body).toEqual({ jobId: MANUAL_IMPORT_JOB_ID });
      expect(added).toEqual([
        { name: 'import', data: { dataset: 'scuole', trigger: 'manual' }, opts: { ...IMPORT_JOB_OPTIONS, ...MANUAL_IMPORT_JOB_OPTIONS } },
      ]);
      expect(MANUAL_IMPORT_JOB_OPTIONS).toEqual({ jobId: 'manual-scuole', removeOnComplete: true, removeOnFail: true });
      expect(await lastAudit()).toMatchObject({ action: 'imports.run', target: 'scuole' });
    });

    it('click ripetuti: un solo job in coda, stesso id restituito (202)', async () => {
      await admin.post('/api/admin/imports/scuole/run').expect(202);
      const again = await admin.post('/api/admin/imports/scuole/run').expect(202);
      expect(again.body).toEqual({ jobId: MANUAL_IMPORT_JOB_ID });
      expect(added).toHaveLength(1);
    });

    it('POST run: dataset sconosciuto → 404, viewer → 403', async () => {
      await admin.post('/api/admin/imports/altro/run').expect(404);
      await viewer.post('/api/admin/imports/scuole/run').expect(403);
      expect(added).toEqual([]);
    });

    it('GET storico import con stato della versione, piu\' recenti prima', async () => {
      const v = await insertVersion('pending_confirmation');
      await ds.query(
        `insert into import_runs (dataset, trigger, status, started_at, finished_at, rows, error, version_id) values
         ('scuole', 'cron', 'failed', now() - interval '2 hours', now() - interval '2 hours', 0, 'download fallito', null),
         ('scuole', 'manual', 'pending_confirmation', now() - interval '1 hour', now(), 5, null, $1)`,
        [v],
      );
      const res = await viewer.get('/api/admin/imports/scuole?limit=1').expect(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0]).toMatchObject({ trigger: 'manual', status: 'pending_confirmation', rows: 5, versionId: v, versionStatus: 'pending_confirmation' });
      expect((await viewer.get('/api/admin/imports/scuole').expect(200)).body).toHaveLength(2);
      await viewer.get('/api/admin/imports/scuole?limit=0').expect(400);
      await viewer.get('/api/admin/imports/scuole?limit=abc').expect(400);
      await viewer.get('/api/admin/imports/altro').expect(404);
    });

    it('conferma di una versione in attesa la attiva, con audit', async () => {
      const v = await insertVersion('pending_confirmation');
      const res = await admin.post(`/api/admin/imports/scuole/versions/${v}/confirm`).expect(200);
      expect(res.body).toEqual({ activeVersionId: v });
      expect(await lastAudit()).toMatchObject({ action: 'dataset.confirm', target: 'scuole' });
    });

    it('conferma: id non uuid → 400, inesistente → 404, non in attesa → 409', async () => {
      await admin.post('/api/admin/imports/scuole/versions/xyz/confirm').expect(400);
      await admin.post('/api/admin/imports/scuole/versions/00000000-0000-4000-8000-000000000000/confirm').expect(404);
      const staging = await insertVersion('staging');
      await admin.post(`/api/admin/imports/scuole/versions/${staging}/confirm`).expect(409);
    });

    it('rollback riattiva la precedente; senza precedente → 409', async () => {
      await admin.post('/api/admin/imports/scuole/rollback').expect(409);
      const old = await insertVersion('superseded', { activatedDaysAgo: 2 });
      await insertVersion('active', { active: true, activatedDaysAgo: 1 });
      const res = await admin.post('/api/admin/imports/scuole/rollback').expect(200);
      expect(res.body).toEqual({ activeVersionId: old });
      expect(await lastAudit()).toMatchObject({ action: 'dataset.rollback', target: 'scuole' });
    });
  });

  describe('chiavi pubbliche', () => {
    const createKey = async (body: object = { name: 'sito', origins: [SITE], allowServer: false }) =>
      (await admin.post('/api/admin/public-keys').send(body).expect(201)).body as {
        record: { id: string; origins: string[] };
        token: string;
      };

    it('creare chiave restituisce token una volta e reveal lo ridà', async () => {
      const body = await createKey();
      expect(body.token).toMatch(/^vpa1p\./);
      const res = await admin.get(`/api/admin/public-keys/${body.record.id}/reveal`).expect(200);
      expect(res.body.token).toBe(body.token);
      expect(res.headers['cache-control']).toBe('no-store');
      const audit = await lastAudit();
      expect(audit).toMatchObject({ action: 'public_key.reveal', target: body.record.id });
      expect(JSON.stringify(audit)).not.toContain(body.token);
    });

    it('reveal: viewer → 403 (forbidden_role), chiave ignota → 404', async () => {
      const { record } = await createKey();
      await viewer.get(`/api/admin/public-keys/${record.id}/reveal`).expect(403);
      await runtime.observations.flush();
      expect(await ds.query(`select kind from access_observations where kind = 'forbidden_role'`)).toHaveLength(1);
      await admin.get('/api/admin/public-keys/AAAAAAAAAAAAAAAA/reveal').expect(404);
      await admin.get('/api/admin/public-keys/non-valido/reveal').expect(400);
    });

    it('reveal di una chiave revocata → 409', async () => {
      const { record } = await createKey();
      await admin.post(`/api/admin/public-keys/${record.id}/revoke`).expect(204);
      const res = await admin.get(`/api/admin/public-keys/${record.id}/reveal`).expect(409);
      expect(res.body.errore).toMatch(/revocata/);
    });

    it('PATCH senza campi → 400', async () => {
      const { record } = await createKey();
      await admin.patch(`/api/admin/public-keys/${record.id}`).send({}).expect(400);
    });

    it('list non contiene token né secret_enc', async () => {
      await createKey();
      const res = await viewer.get('/api/admin/public-keys').expect(200);
      expect(res.body).toHaveLength(1);
      expect(JSON.stringify(res.body)).not.toMatch(/vpa1p\.|secret/);
    });

    it('origine non valida rifiutata', async () => {
      await admin.post('/api/admin/public-keys').send({ name: 'x', origins: ['javascript:alert(1)'], allowServer: false }).expect(400);
      await admin.post('/api/admin/public-keys').send({ name: 'x', origins: ['http://www.comune.example'], allowServer: false }).expect(400);
      await admin.post('/api/admin/public-keys').send({ name: 'x', origins: [`${SITE}/path`], allowServer: false }).expect(400);
      await admin.post('/api/admin/public-keys').send({ name: 'x', origins: 'https://a.example', allowServer: false }).expect(400);
      await admin.post('/api/admin/public-keys').send({ name: '', origins: [SITE], allowServer: false }).expect(400);
      expect(await ds.query('select id from public_keys')).toHaveLength(0);
    });

    it('http://localhost:<porta> ammessa fuori da production', async () => {
      await createKey({ name: 'dev', origins: ['http://localhost:5173'], allowServer: false });
    });

    it('PATCH aggiorna, revoke revoca; chiave ignota → 404; viewer → 403', async () => {
      const { record } = await createKey();
      const res = await admin.patch(`/api/admin/public-keys/${record.id}`).send({ name: 'nuovo', allowServer: true }).expect(200);
      expect(res.body).toMatchObject({ id: record.id, name: 'nuovo', allowServer: true, origins: [SITE] });
      await admin.patch(`/api/admin/public-keys/${record.id}`).send({ origins: ['ftp://x'] }).expect(400);
      await viewer.patch(`/api/admin/public-keys/${record.id}`).send({ name: 'v' }).expect(403);
      await admin.post(`/api/admin/public-keys/${record.id}/revoke`).expect(204);
      expect((await admin.get('/api/admin/public-keys').expect(200)).body[0].status).toBe('revoked');
      await admin.post('/api/admin/public-keys/AAAAAAAAAAAAAAAA/revoke').expect(404);
      await admin.patch('/api/admin/public-keys/AAAAAAAAAAAAAAAA').send({ name: 'x' }).expect(404);
    });
  });

  describe('modalita\' di accesso e osservazioni', () => {
    it('GET/PUT modalita\' con audit e access:changed', async () => {
      expect((await viewer.get('/api/admin/access/mode').expect(200)).body).toEqual({ mode: 'observe', activeKeys: 0 });
      await admin.post('/api/admin/public-keys').send({ name: 'sito', origins: [SITE], allowServer: false }).expect(201);
      await admin.put('/api/admin/access/mode').send({ mode: 'enforce' }).expect(200, { mode: 'enforce' });
      expect((await viewer.get('/api/admin/access/mode').expect(200)).body).toEqual({ mode: 'enforce', activeKeys: 1 });
      expect(await lastAudit()).toMatchObject({ action: 'access.mode', target: 'public.accessMode', before: { mode: 'observe' }, after: { mode: 'enforce' } });
      expect(published.map((p) => p[0])).toContain(ACCESS_CHANGED_CHANNEL);
      expect(await runtime.settings.get('public.accessMode')).toBe('enforce');
      await admin.put('/api/admin/access/mode').send({ mode: 'off' }).expect(400);
      await viewer.put('/api/admin/access/mode').send({ mode: 'observe' }).expect(403);
    });

    it('enforce senza chiavi attive → 409 (il sito resterebbe bloccato); observe sempre ammesso', async () => {
      const res = await admin.put('/api/admin/access/mode').send({ mode: 'enforce' }).expect(409);
      expect(res.body.errore).toMatch(/chiave/);
      expect(await runtime.settings.get('public.accessMode')).toBe('observe');
      const { record } = (await admin.post('/api/admin/public-keys').send({ name: 'sito', origins: [SITE], allowServer: false }).expect(201)).body as {
        record: { id: string };
      };
      await admin.post(`/api/admin/public-keys/${record.id}/revoke`).expect(204);
      await admin.put('/api/admin/access/mode').send({ mode: 'enforce' }).expect(409);
      await admin.put('/api/admin/access/mode').send({ mode: 'observe' }).expect(200);
    });

    it('osservazioni aggregate per giorni e filtri', async () => {
      await insertObservation({ day: daysAgo(0), count: 2, origin: 'https://a.example' });
      await insertObservation({ day: daysAgo(1), count: 3, origin: 'https://a.example' });
      await insertObservation({ day: daysAgo(10), count: 5, origin: 'https://a.example' });
      await insertObservation({ day: daysAgo(0), kind: 'origin_not_allowed', status: 403, origin: 'https://b.example' });
      const res = await viewer.get('/api/admin/access/observations').expect(200);
      expect(res.body.truncated).toBe(false);
      expect(res.body.items).toHaveLength(2);
      const a = (res.body.items as { origin: string; count: number }[]).find((i) => i.origin === 'https://a.example');
      expect(a).toMatchObject({ surface: 'public', kind: 'no_key', status: 401, count: 5, path: '/public/scuole', ipTrunc: '10.1.2.0', keyId: null });
      const filtered = await viewer.get('/api/admin/access/observations?kind=origin_not_allowed&days=30').expect(200);
      expect(filtered.body.items).toHaveLength(1);
      const wide = await viewer.get('/api/admin/access/observations?kind=no_key&days=30&status=401&surface=public').expect(200);
      expect(wide.body.items[0].count).toBe(10);
    });

    it.each(['days=0', 'days=91', 'kind=boh', 'surface=altro', 'status=abc', 'ignoto=1'])('osservazioni con %s → 400', async (q) => {
      await viewer.get(`/api/admin/access/observations?${q}`).expect(400);
    });
  });

  describe('client legacy', () => {
    it('GET /legacy mostra solo le osservazioni legacy', async () => {
      await insertObservation({ day: daysAgo(0), kind: 'legacy', status: 410, origin: SITE });
      await insertObservation({ day: daysAgo(0), kind: 'no_key' });
      const res = await viewer.get('/api/admin/legacy').expect(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0]).toMatchObject({ kind: 'legacy', origin: SITE });
    });

    it('GET /legacy distingue i client per user-agent; la vista accessi generale no', async () => {
      await insertObservation({ day: daysAgo(0), kind: 'legacy', status: 410, origin: SITE, ua: 'curl/8.0', count: 2 });
      await insertObservation({ day: daysAgo(0), kind: 'legacy', status: 410, origin: SITE, ua: 'Mozilla/5.0', count: 3 });
      const res = await viewer.get('/api/admin/legacy').expect(200);
      const items = res.body.items as { userAgent: string; count: number }[];
      expect(items.map((i) => [i.userAgent, i.count]).sort()).toEqual([['Mozilla/5.0', 3], ['curl/8.0', 2]]);
      const filtered = await viewer.get('/api/admin/access/observations?kind=legacy').expect(200);
      expect(filtered.body.items).toHaveLength(2);
      const all = await viewer.get('/api/admin/access/observations').expect(200);
      expect(all.body.items).toHaveLength(1);
      expect(all.body.items[0]).toMatchObject({ count: 5 });
      expect(all.body.items[0]).not.toHaveProperty('userAgent');
    });

    it('enroll da osservazione legacy aggiunge origine', async () => {
      const id = ((await admin.post('/api/admin/public-keys').send({ name: 'sito', origins: [SITE], allowServer: false }).expect(201)).body as {
        record: { id: string };
      }).record.id;
      const res = await admin.post('/api/admin/legacy/enroll').send({ origin: 'https://altro.example', keyId: id }).expect(200);
      expect(res.body.record.origins).toEqual([SITE, 'https://altro.example']);
      expect(res.body.token).toBeUndefined();
      expect((await runtime.publicKeys.list()).find((k) => k.id === id)!.origins).toContain('https://altro.example');
      expect(await lastAudit()).toMatchObject({ action: 'legacy.enroll', target: id, after: { origin: 'https://altro.example' } });
    });

    it('enroll concorrenti sulla stessa chiave: nessuna origine persa', async () => {
      const id = ((await admin.post('/api/admin/public-keys').send({ name: 'sito', origins: [SITE], allowServer: false }).expect(201)).body as {
        record: { id: string };
      }).record.id;
      published = [];
      const origins = ['https://a1.example', 'https://a2.example', 'https://a3.example', 'https://a4.example'];
      await Promise.all(origins.map((origin) => admin.post('/api/admin/legacy/enroll').send({ origin, keyId: id }).expect(200)));
      const key = (await runtime.publicKeys.list()).find((k) => k.id === id)!;
      expect([...key.origins].sort()).toEqual([SITE, ...origins].sort());
      const audits = (await ds.query(`select action from admin_audit where target = $1 and action in ('legacy.enroll', 'public_key.update')`, [id])) as unknown[];
      expect(audits).toHaveLength(8);
    });

    it('enroll di un\'origine gia\' presente: nessuna modifica alla chiave, audit legacy.enroll', async () => {
      const id = ((await admin.post('/api/admin/public-keys').send({ name: 'sito', origins: [SITE], allowServer: false }).expect(201)).body as {
        record: { id: string };
      }).record.id;
      await admin.post('/api/admin/legacy/enroll').send({ origin: SITE, keyId: id }).expect(200);
      expect(await ds.query(`select id from admin_audit where target = $1 and action = 'public_key.update'`, [id])).toHaveLength(0);
      expect(await lastAudit()).toMatchObject({ action: 'legacy.enroll', target: id });
    });

    it('addOrigin: access:changed solo dopo il commit e solo se cambia', async () => {
      const events: string[] = [];
      const svc = new PublicKeysService(ds, new SecretBox(new Map([['k1', Buffer.alloc(32, 9)]]), 'k1'), {
        publish: (channel) => {
          events.push(channel);
          return Promise.resolve(1);
        },
      });
      const { record } = await svc.create({ name: 'sito', origins: [SITE], allowServer: false }, 'admin');
      events.length = 0;
      const updated = await svc.addOrigin(record.id, 'https://nuova.example', 'admin');
      expect(updated.origins).toEqual([SITE, 'https://nuova.example']);
      expect(events).toEqual([ACCESS_CHANGED_CHANNEL]);
      await svc.addOrigin(record.id, 'https://nuova.example', 'admin');
      expect(events).toEqual([ACCESS_CHANGED_CHANNEL]);
      await expect(svc.addOrigin(record.id, 'https://x.example/p', 'admin')).rejects.toThrow(PublicKeyInputError);
      await svc.revoke(record.id, 'admin');
      await expect(svc.addOrigin(record.id, 'https://y.example', 'admin')).rejects.toThrow(PublicKeyRevokedError);
      await expect(svc.addOrigin('AAAAAAAAAAAAAAAA', 'https://y.example', 'admin')).rejects.toThrow(PublicKeyNotFoundError);
    });

    it('enroll su chiave revocata → 409', async () => {
      const id = ((await admin.post('/api/admin/public-keys').send({ name: 'sito', origins: [SITE], allowServer: false }).expect(201)).body as {
        record: { id: string };
      }).record.id;
      await admin.post(`/api/admin/public-keys/${id}/revoke`).expect(204);
      await admin.post('/api/admin/legacy/enroll').send({ origin: 'https://altro.example', keyId: id }).expect(409);
    });

    it('enroll con nome crea una chiave nuova con l\'origine', async () => {
      const res = await admin.post('/api/admin/legacy/enroll').send({ origin: SITE, name: 'sito legacy' }).expect(201);
      expect(res.body.token).toMatch(/^vpa1p\./);
      expect(res.body.record).toMatchObject({ name: 'sito legacy', origins: [SITE], allowServer: false, status: 'active' });
      expect(await lastAudit()).toMatchObject({ action: 'legacy.enroll', target: res.body.record.id });
    });

    it('enroll: ne\' keyId ne\' name, entrambi, origine non valida → 400; chiave ignota → 404; viewer → 403', async () => {
      await admin.post('/api/admin/legacy/enroll').send({ origin: SITE }).expect(400);
      await admin.post('/api/admin/legacy/enroll').send({ origin: SITE, name: 'x', keyId: 'AAAAAAAAAAAAAAAA' }).expect(400);
      await admin.post('/api/admin/legacy/enroll').send({ origin: 'nope', name: 'x' }).expect(400);
      await admin.post('/api/admin/legacy/enroll').send({ origin: SITE, keyId: 'AAAAAAAAAAAAAAAA' }).expect(404);
      await viewer.post('/api/admin/legacy/enroll').send({ origin: SITE, name: 'x' }).expect(403);
    });
  });

  describe('audit', () => {
    it('elenco dal piu\' recente con cursore before (id)', async () => {
      for (const a of ['a1', 'a2', 'a3']) {
        await ds.query(`insert into admin_audit (actor, action, target) values ('t', $1, 'x')`, [a]);
      }
      const page1 = await viewer.get('/api/admin/audit?limit=2').expect(200);
      expect(page1.body.items.map((i: { action: string }) => i.action)).toEqual(['a3', 'a2']);
      expect(typeof page1.body.nextBefore).toBe('string');
      const page2 = await viewer.get(`/api/admin/audit?limit=2&before=${page1.body.nextBefore}`).expect(200);
      // Anche i login di admin e viewer del beforeEach sono nell'audit.
      expect(page2.body.items[0].action).toBe('a1');
      await viewer.get('/api/admin/audit?limit=501').expect(400);
      await viewer.get('/api/admin/audit?before=abc').expect(400);
    });
  });

  describe('dashboard', () => {
    it('dashboard segnala no_active_version prima del primo import', async () => {
      const res = await viewer.get('/api/admin/dashboard').expect(200);
      expect(res.body).toMatchObject({ accessMode: 'observe', legacyCallers7d: 0, unknownAccess7d: 0 });
      expect(res.body.datasets[0]).toMatchObject({ dataset: 'scuole', activeVersionId: null, lastRun: null });
      expect(res.body.datasets[0].alerts).toContain('no_active_version');
    });

    it('dashboard segnala stale', async () => {
      await ageActiveVersion(4);
      expect((await admin.get('/api/admin/dashboard')).body.datasets[0].alerts).toEqual(['stale']);
    });

    it('import unchanged recente sulla versione attiva: non stale; import rejected segnalato', async () => {
      const v = await ageActiveVersion(10);
      await ds.query(
        `insert into import_runs (dataset, trigger, status, finished_at, version_id) values ('scuole', 'cron', 'unchanged', now(), $1)`,
        [v],
      );
      let res = await viewer.get('/api/admin/dashboard').expect(200);
      expect(res.body.datasets[0].alerts).toEqual([]);
      await ds.query(
        `insert into import_runs (dataset, trigger, status, started_at, finished_at, version_id, error)
         values ('scuole', 'cron', 'rejected', now() + interval '1 second', now() + interval '1 second', $1, 'contenuto annullato')`,
        [v],
      );
      res = await viewer.get('/api/admin/dashboard').expect(200);
      expect(res.body.datasets[0].alerts).toEqual(['import_rejected']);
    });

    it('versione recente: nessun allarme; import fallito e versione in attesa segnalati', async () => {
      const v = await ageActiveVersion(1);
      let res = await viewer.get('/api/admin/dashboard').expect(200);
      expect(res.body.datasets[0]).toMatchObject({ activeVersionId: v, rows: 10, alerts: [] });
      await insertVersion('pending_confirmation');
      await ds.query(`insert into import_runs (dataset, trigger, status, finished_at, error) values ('scuole', 'cron', 'failed', now(), 'HTTP 500')`);
      res = await viewer.get('/api/admin/dashboard').expect(200);
      expect(res.body.datasets[0].lastRun).toMatchObject({ status: 'failed', error: 'HTTP 500' });
      expect(res.body.datasets[0].alerts).toEqual(expect.arrayContaining(['import_failed', 'pending_confirmation']));
    });

    it('conteggi legacy e accessi non autorizzati su 7 giorni', async () => {
      await insertObservation({ day: daysAgo(0), kind: 'legacy', status: 410, origin: SITE, count: 4 });
      await insertObservation({ day: daysAgo(1), kind: 'legacy', status: 410, origin: SITE, count: 1 });
      await insertObservation({ day: daysAgo(2), kind: 'legacy', status: 410, origin: '', ip: '10.9.9.0' });
      await insertObservation({ day: daysAgo(20), kind: 'legacy', status: 410, origin: 'https://vecchio.example' });
      await insertObservation({ day: daysAgo(0), kind: 'no_key', count: 7 });
      await insertObservation({ day: daysAgo(30), kind: 'no_key', count: 100 });
      const res = await viewer.get('/api/admin/dashboard').expect(200);
      expect(res.body.legacyCallers7d).toBe(2);
      expect(res.body.unknownAccess7d).toBe(7);
      expect(res.body.adminRejected7d).toBe(0);
    });

    it('rifiuti admin contati a parte (adminRejected7d), non in unknownAccess7d', async () => {
      await insertObservation({ day: daysAgo(0), kind: 'no_key', count: 2 });
      await insertObservation({ day: daysAgo(1), surface: 'admin', kind: 'forbidden_role', status: 403, count: 3 });
      await insertObservation({ day: daysAgo(9), surface: 'admin', kind: 'login_failed', status: 401, count: 50 });
      const res = await viewer.get('/api/admin/dashboard').expect(200);
      expect(res.body.unknownAccess7d).toBe(2);
      expect(res.body.adminRejected7d).toBe(3);
    });

    it('alerts.staleDays configurabile', async () => {
      await ageActiveVersion(2);
      await runtime.settings.set('alerts.staleDays', 1, 'test');
      expect((await viewer.get('/api/admin/dashboard')).body.datasets[0].alerts).toEqual(['stale']);
    });
  });

  it('senza sessione ogni route → 401', async () => {
    for (const p of ['/api/admin/sources', '/api/admin/dashboard', '/api/admin/audit', '/api/admin/public-keys', '/api/admin/legacy']) {
      await http().get(p).expect(401);
    }
  });
});
