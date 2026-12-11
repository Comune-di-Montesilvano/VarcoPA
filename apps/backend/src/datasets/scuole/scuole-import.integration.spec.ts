import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { DataSource } from 'typeorm';
import { requireTestDatabaseUrl } from '../../test-support/test-database-url.js';
import { createTempDatabase } from '../../database/test-db.js';
import { ENTITIES, MIGRATIONS } from '../../database/schema.list.js';
import { SecretBox } from '../../crypto/secret-box.js';
import { AppSetting } from '../../settings/app-setting.entity.js';
import { AppSettingsService } from '../../settings/app-settings.service.js';
import { EgressError } from '../egress/safe-fetch.js';
import { DatasetVersionsService } from '../dataset-versions.service.js';
import { ScuoleImportService, isRetryable } from './scuole-import.service.js';

type Fixture = { '@graph': unknown[] };
const fixture = JSON.parse(
  readFileSync(new URL('../../common/testing/fixtures/miur-scuole.sample.json', import.meta.url), 'utf8'),
) as Fixture;
const FIXTURE_VALID = 24;

const toBuffer = (body: unknown) => (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)));
const serve = (body: unknown) => () => Promise.resolve(toBuffer(body));
const slow = (body: unknown) => () => new Promise<Buffer>((r) => setTimeout(() => r(toBuffer(body)), 300));
const firstN = (f: Fixture, n: number): Fixture => ({ '@graph': f['@graph'].slice(0, n) });

describe('ScuoleImportService', () => {
  let ds: DataSource;
  let drop: () => Promise<void>;
  let versions: DatasetVersionsService;
  let settings: AppSettingsService;
  let svc: ScuoleImportService;

  const countRows = async (versionId: string | null) =>
    Number((await ds.query('select count(*)::int as n from scuole where version_id = $1', [versionId]))[0].n);
  const countVersions = async () =>
    Number((await ds.query(`select count(*)::int as n from dataset_versions where dataset = 'scuole'`))[0].n);
  const versionStatus = async (id: string | null) =>
    ((await ds.query('select status from dataset_versions where id = $1', [id]))[0] as { status: string } | undefined)
      ?.status;

  beforeAll(async () => {
    const tmp = await createTempDatabase(requireTestDatabaseUrl(), 'imp');
    drop = tmp.drop;
    ds = await new DataSource({
      type: 'postgres',
      url: tmp.url,
      entities: ENTITIES,
      migrations: MIGRATIONS,
      synchronize: false,
    }).initialize();
    await ds.runMigrations();
    settings = new AppSettingsService(
      ds.getRepository(AppSetting),
      new SecretBox(new Map([['k1', Buffer.alloc(32, 7)]]), 'k1'),
    );
    versions = new DatasetVersionsService(ds);
    svc = new ScuoleImportService(ds, versions, settings, { internalAllow: [] });
  });
  afterAll(async () => {
    try {
      await ds?.destroy();
    } finally {
      await drop?.();
    }
  });
  beforeEach(async () => {
    await ds.query('delete from import_runs');
    await ds.query('delete from dataset_active');
    await ds.query('delete from dataset_versions');
    await ds.query('delete from app_settings');
    await ds.query('delete from admin_audit');
    await ds.query(`update dataset_sources set url = $1, enabled = true, min_ratio = 0.9 where dataset = 'scuole'`, [
      'https://dati.istruzione.it/opendata/example.json',
    ]);
  });

  it('la migrazione semina la sorgente scuole (MIUR, ogni giorno alle 3, soglia 0.9)', async () => {
    await ds.query(`delete from dataset_sources`);
    await ds.query(`delete from migrations where name like 'SeedScuoleSource%'`);
    await ds.runMigrations();
    const [src] = await ds.query(`select url, cron, enabled, min_ratio::float as min_ratio from dataset_sources where dataset = 'scuole'`);
    expect(src.url).toMatch(/^https:\/\/dati\.istruzione\.it\/opendata\/.+\.json$/);
    expect(src).toMatchObject({ cron: '0 3 * * *', enabled: true, min_ratio: 0.9 });
  });

  it('primo import attiva la versione', async () => {
    const o = await svc.run('manual', serve(fixture));
    expect(o.status).toBe('succeeded');
    expect(o.rows).toBe(FIXTURE_VALID);
    expect(await versions.activeVersionId('scuole')).toBe(o.versionId);
    expect(await countRows(o.versionId)).toBe(FIXTURE_VALID);
    const [run] = await ds.query('select * from import_runs where id = $1', [o.runId]);
    expect(run).toMatchObject({ status: 'succeeded', trigger: 'manual', rows: FIXTURE_VALID, version_id: o.versionId });
    expect(run.finished_at).not.toBeNull();
  });

  it('deduplica per codice_scuola (ultimo vince)', async () => {
    const graph = fixture['@graph'] as Record<string, unknown>[];
    const first = graph.find((r) => r['miur:CODICESCUOLA'])!;
    const dup = { ...first, 'miur:DENOMINAZIONESCUOLA': 'NOME AGGIORNATO' };
    const o = await svc.run('manual', serve({ '@graph': [...graph, dup] }));
    expect(o.rows).toBe(FIXTURE_VALID);
    const [row] = await ds.query('select nome_scuola from scuole where version_id = $1 and codice_scuola = $2', [
      o.versionId,
      first['miur:CODICESCUOLA'],
    ]);
    expect(row.nome_scuola).toBe('NOME AGGIORNATO');
  });

  it('calo sotto il 90% → pending_confirmation, attiva invariata', async () => {
    const a = await svc.run('manual', serve(fixture));
    const b = await svc.run('manual', serve(firstN(fixture, 5)));
    expect(b.status).toBe('pending_confirmation');
    expect(await versions.activeVersionId('scuole')).toBe(a.versionId);
    expect(await versionStatus(b.versionId)).toBe('pending_confirmation');
  });

  it('confirm attiva la versione in attesa', async () => {
    const a = await svc.run('manual', serve(fixture));
    const b = await svc.run('manual', serve(firstN(fixture, 5)));
    expect(b.status).toBe('pending_confirmation');
    await versions.confirm('scuole', b.versionId!, 'tester');
    expect(await versions.activeVersionId('scuole')).toBe(b.versionId);
    expect(await versionStatus(a.versionId)).toBe('superseded');
    const [audit] = await ds.query(`select actor, action from admin_audit`);
    expect(audit).toEqual({ actor: 'tester', action: 'dataset.confirm' });
  });

  it('confirm rifiuta una versione non in attesa', async () => {
    const a = await svc.run('manual', serve(fixture));
    await expect(versions.confirm('scuole', a.versionId!, 'tester')).rejects.toThrow();
  });

  it('una nuova versione attivata invalida la pending precedente', async () => {
    await svc.run('manual', serve(fixture));
    const b = await svc.run('manual', serve(firstN(fixture, 5)));
    const c = await svc.run('manual', serve(fixture));
    expect(c.status).toBe('succeeded');
    expect(await versionStatus(b.versionId)).toBe('failed');
    expect(await countRows(b.versionId)).toBe(0);
    await expect(versions.confirm('scuole', b.versionId!, 'tester')).rejects.toThrow();
  });

  it('JSON malformato → failed, attiva invariata, nessuna riga staging', async () => {
    const a = await svc.run('manual', serve(fixture));
    const b = await svc.run('manual', serve(Buffer.from('{')));
    expect(b.status).toBe('failed');
    expect(b.errorKind).toBe('format');
    expect(await versions.activeVersionId('scuole')).toBe(a.versionId);
    // La versione nasce solo dopo download e parsing riusciti.
    expect(b.versionId).toBeNull();
    expect(await countVersions()).toBe(1);
    const [run] = await ds.query('select status, error from import_runs where id = $1', [b.runId]);
    expect(run.status).toBe('failed');
  });

  it("l'errore non riporta il body remoto", async () => {
    const b = await svc.run('manual', serve(Buffer.from('{"segreto-remoto-xyz')));
    expect(b.status).toBe('failed');
    expect(b.error).not.toContain('segreto');
    const [run] = await ds.query('select error from import_runs where id = $1', [b.runId]);
    expect(run.error).not.toContain('segreto');
  });

  it('zero righe valide → failed', async () => {
    const o = await svc.run('manual', serve({ '@graph': [{}] }));
    expect(o.status).toBe('failed');
    expect(o.errorKind).toBe('empty');
  });

  it('@graph vuoto → failed empty', async () => {
    const o = await svc.run('manual', serve({ '@graph': [] }));
    expect(o).toMatchObject({ status: 'failed', errorKind: 'empty' });
    expect(isRetryable(o)).toBe(false);
  });

  it('formato non riconosciuto → failed format', async () => {
    const o = await svc.run('manual', serve({ foo: 1 }));
    expect(o).toMatchObject({ status: 'failed', errorKind: 'format' });
  });

  it('due run concorrenti: uno solo importa', async () => {
    const [x, y] = await Promise.all([svc.run('manual', slow(fixture)), svc.run('manual', serve(fixture))]);
    const failed = [x, y].filter((s) => s.status === 'failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ errorKind: 'locked', error: 'import già in corso' });
    expect(isRetryable(failed[0]!)).toBe(false);
    const runs: { status: string }[] = await ds.query('select status from import_runs');
    expect(runs.filter((r) => r.status === 'running')).toHaveLength(0);
    expect(runs.map((r) => r.status).sort()).toEqual(['failed', 'succeeded']);
  });

  it('il lock viene rilasciato dopo un errore', async () => {
    await svc.run('manual', () => Promise.reject(new Error('boom')));
    expect((await svc.run('manual', serve(fixture))).status).toBe('succeeded');
  });

  it('rollback riattiva la precedente', async () => {
    const a = await svc.run('manual', serve(fixture));
    const b = await svc.run('manual', serve(fixture));
    expect(await versions.rollback('scuole', 't')).toBe(a.versionId);
    expect(await versions.activeVersionId('scuole')).toBe(a.versionId);
    expect(await versionStatus(b.versionId)).toBe('superseded');
  });

  it('rollback senza versione precedente lancia', async () => {
    await svc.run('manual', serve(fixture));
    await expect(versions.rollback('scuole', 't')).rejects.toThrow();
  });

  it('prune mantiene keep versioni', async () => {
    for (let i = 0; i < 5; i++) await svc.run('manual', serve(fixture));
    expect(await countVersions()).toBe(3);
    const n = Number((await ds.query('select count(*)::int as n from scuole'))[0].n);
    expect(n).toBe(3 * FIXTURE_VALID);
  });

  it('prune: una serie di versioni fallite non elimina le versioni per il rollback', async () => {
    const a = await svc.run('manual', serve(fixture));
    await svc.run('manual', serve(fixture));
    for (let i = 0; i < 5; i++) {
      await ds.query(`insert into dataset_versions (dataset, status, error) values ('scuole', 'failed', 'x')`);
    }
    await versions.prune('scuole', 3);
    const statuses: { status: string }[] = await ds.query(`select status from dataset_versions`);
    expect(statuses.filter((s) => s.status === 'failed')).toHaveLength(3);
    expect(await versions.rollback('scuole', 't')).toBe(a.versionId);
  });

  it('keepVersions = 1: la versione in attesa sopravvive, minimo 2 versioni utili', async () => {
    await settings.set('datasets.keepVersions', 1, 'test');
    const a = await svc.run('manual', serve(fixture));
    const b = await svc.run('manual', serve(firstN(fixture, 5)));
    expect(b.status).toBe('pending_confirmation');
    expect(await versionStatus(b.versionId)).toBe('pending_confirmation');
    expect(await versions.activeVersionId('scuole')).toBe(a.versionId);
    const [run] = await ds.query('select status, version_id from import_runs where id = $1', [b.runId]);
    expect(run).toEqual({ status: 'pending_confirmation', version_id: b.versionId });
    for (let i = 0; i < 3; i++) expect((await svc.run('manual', serve(fixture))).status).toBe('succeeded');
    const kept: { n: number }[] = await ds.query(
      `select count(*)::int as n from dataset_versions where status in ('active', 'superseded')`,
    );
    expect(kept[0]!.n).toBe(2);
  });

  it('un import interrotto (staging e run running residui) viene chiuso al run successivo', async () => {
    const a = await svc.run('manual', serve(fixture));
    const [leftover] = await ds.query(
      `insert into dataset_versions (dataset, status) values ('scuole', 'staging') returning id`,
    );
    await ds.query(
      `insert into scuole (version_id, codice_scuola, nome_scuola)
       select $1, codice_scuola, nome_scuola from scuole where version_id = $2`,
      [leftover.id, a.versionId],
    );
    const [stuck] = await ds.query(
      `insert into import_runs (dataset, trigger, status) values ('scuole', 'cron', 'running') returning id`,
    );
    const b = await svc.run('manual', serve(fixture));
    expect(b.status).toBe('succeeded');
    expect(await versionStatus(leftover.id)).toBe('failed');
    expect(await countRows(leftover.id)).toBe(0);
    const [run] = await ds.query('select status, error, finished_at from import_runs where id = $1', [stuck.id]);
    expect(run).toMatchObject({ status: 'failed', error: 'interrotto' });
    expect(run.finished_at).not.toBeNull();
  });

  it("sblocco fallito: esito invariato, connessione scartata, lock non trattenuto", async () => {
    const original = ds.createQueryRunner.bind(ds);
    let destroy: ReturnType<typeof vi.fn> | undefined;
    const spy = vi.spyOn(ds, 'createQueryRunner').mockImplementationOnce((...args) => {
      const qr = original(...args);
      const query = qr.query.bind(qr);
      qr.query = ((sql: string, params?: unknown[]) =>
        sql.includes('pg_advisory_unlock')
          ? Promise.reject(new Error('unlock ko'))
          : query(sql, params)) as typeof qr.query;
      destroy = vi.spyOn(qr as unknown as { releasePostgresConnection(e?: Error): Promise<void> }, 'releasePostgresConnection') as unknown as ReturnType<typeof vi.fn>;
      return qr;
    });
    try {
      const o = await svc.run('manual', serve(fixture));
      expect(o.status).toBe('succeeded');
      expect(destroy).toHaveBeenCalledWith(expect.any(Error));
    } finally {
      spy.mockRestore();
    }
    // Chiusa la sessione, il lock cade: un nuovo import parte.
    await vi.waitFor(async () => expect((await svc.run('manual', serve(fixture))).status).toBe('succeeded'), {
      timeout: 5000,
      interval: 100,
    });
  });

  it('prune usa datasets.keepVersions', async () => {
    await settings.set('datasets.keepVersions', 2, 'test');
    for (let i = 0; i < 4; i++) await svc.run('manual', serve(fixture));
    expect(await countVersions()).toBe(2);
  });

  it('download fallito: versione attiva servita invariata, errore ritentabile', async () => {
    const a = await svc.run('manual', serve(fixture));
    const b = await svc.run('cron', () => Promise.reject(new EgressError('network', 'down')));
    expect(b.status).toBe('failed');
    expect(b.errorKind).toBe('download');
    expect(b.versionId).toBeNull();
    expect(await versions.activeVersionId('scuole')).toBe(a.versionId);
    expect(await countVersions()).toBe(1);
    expect(isRetryable(b)).toBe(true);
  });

  it.each(['timeout', 'http_status'] as const)('download %s è ritentabile', async (reason) => {
    const o = await svc.run('cron', () => Promise.reject(new EgressError(reason, 'x')));
    expect(o).toMatchObject({ status: 'failed', errorKind: 'download' });
    expect(isRetryable(o)).toBe(true);
  });

  it.each(['redirect', 'too_large', 'resolved_private', 'scheme', 'config'] as const)(
    'download %s non è ritentabile',
    async (reason) => {
      const o = await svc.run('cron', () => Promise.reject(new EgressError(reason, 'x')));
      expect(o).toMatchObject({ status: 'failed', errorKind: 'download' });
      expect(isRetryable(o)).toBe(false);
    },
  );

  it("URL della sorgente non valido: nessun fetch, failed non ritentabile", async () => {
    await ds.query(`update dataset_sources set url = 'http://dati.istruzione.it/x.json' where dataset = 'scuole'`);
    const fetcher = vi.fn(serve(fixture));
    const o = await svc.run('cron', fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    expect(o).toMatchObject({ status: 'failed', errorKind: 'download' });
    expect(isRetryable(o)).toBe(false);
  });

  it('URL verso indirizzo interno rifiutato', async () => {
    await ds.query(`update dataset_sources set url = 'https://10.0.0.1/x.json' where dataset = 'scuole'`);
    const fetcher = vi.fn(serve(fixture));
    const o = await svc.run('cron', fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    expect(isRetryable(o)).toBe(false);
  });

  it('errore di formato non ritentabile', async () =>
    expect(isRetryable(await svc.run('cron', serve(Buffer.from('{'))))).toBe(false));

  it('errore inatteso: messaggio generico, non ritentabile', async () => {
    const o = await svc.run('cron', () => Promise.reject(new Error('dettaglio interno')));
    expect(o.status).toBe('failed');
    expect(o.error).not.toContain('dettaglio interno');
    expect(isRetryable(o)).toBe(false);
  });

  it('sorgente disabilitata: failed senza fetch', async () => {
    await ds.query(`update dataset_sources set enabled = false where dataset = 'scuole'`);
    const fetcher = vi.fn(serve(fixture));
    const o = await svc.run('cron', fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    expect(o.status).toBe('failed');
    expect(isRetryable(o)).toBe(false);
  });
});
