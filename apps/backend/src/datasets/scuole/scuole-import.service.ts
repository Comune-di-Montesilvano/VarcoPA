import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { DataSource, QueryRunner } from 'typeorm';
import { SETTING_DEFAULTS, type AppSettingsService } from '../../settings/app-settings.service.js';
import { DatasetVersionsService, REJECTED_ERROR } from '../dataset-versions.service.js';
import { EgressError, MIUR_FETCH_DEFAULTS, safeFetch, validateSourceUrl, type EgressReason } from '../egress/safe-fetch.js';
import type { ImportTrigger } from '../import-queue.js';
import { extractMiurRecords, MiurFormatError, normalizeMiurScuola, type ScuolaRow } from './miur-normalizer.js';
import { fetchMiurSparqlRecords, isSparqlSource } from './miur-sparql.js';

/**
 * unchanged: contenuto identico alla versione attiva (nessuna nuova versione,
 * `versionId` e' l'attiva); rejected: contenuto identico a una versione annullata
 * con un rollback (nessuna versione attivata).
 */
export type ImportOutcome = {
  status: 'succeeded' | 'pending_confirmation' | 'unchanged' | 'rejected' | 'failed';
  runId: string;
  versionId: string | null;
  rows: number;
  error?: string;
  errorKind?: 'download' | 'format' | 'empty' | 'locked';
  /** Solo per errorKind 'download': motivo EgressError, decide se ritentare. */
  errorReason?: EgressReason;
};

const RETRYABLE_REASONS: ReadonlySet<EgressReason> = new Set(['network', 'timeout', 'http_status']);

/** true solo per errori di download transitori (EgressError network|timeout|http_status). */
export function isRetryable(o: ImportOutcome): boolean {
  return (
    o.status === 'failed' && o.errorKind === 'download' && o.errorReason !== undefined && RETRYABLE_REASONS.has(o.errorReason)
  );
}

export interface ScuoleImportOptions {
  /** CIDR interni ammessi per l'egress (bootstrap EGRESS_INTERNAL_ALLOW). */
  internalAllow: string[];
}

const DATASET = 'scuole';
const SPARQL_ACCEPT = 'application/sparql-results+json';
const LOCK_KEY = 'import:scuole';
const BATCH = 1000;
const MIN_KEEP_VERSIONS = 2;
const COLUMNS: readonly (keyof ScuolaRow)[] = [
  'codice_scuola',
  'nome_scuola',
  'codice_istituto_riferimento',
  'denominazione_istituto',
  'grado_istruzione',
  'comune',
  'provincia',
  'regione',
  'indirizzo',
  'email',
  'sede_direttivo',
];

/** Errore con esito gia' classificato; il messaggio e' nostro, mai testo remoto. */
class ImportFailure extends Error {
  constructor(
    readonly kind: ImportOutcome['errorKind'] | undefined,
    message: string,
    readonly reason?: EgressReason,
  ) {
    super(message);
  }
}

function classify(err: unknown): ImportFailure {
  if (err instanceof ImportFailure) return err;
  if (err instanceof EgressError) return new ImportFailure('download', `download fallito: ${err.message}`, err.reason);
  if (err instanceof MiurFormatError) return new ImportFailure('format', err.message);
  return new ImportFailure(undefined, 'errore interno durante l\'import');
}

interface Source {
  url: string;
  enabled: boolean;
  min_ratio: string | number;
}

/**
 * Import versionato del dataset scuole (spec §5.2). Un import alla volta per
 * dataset (advisory lock di sessione su una connessione dedicata); su
 * qualunque errore la versione attiva resta servita invariata.
 */
export class ScuoleImportService {
  private readonly logger = new Logger(ScuoleImportService.name);

  constructor(
    private readonly ds: DataSource,
    private readonly versions: DatasetVersionsService,
    private readonly settings: AppSettingsService,
    private readonly opts: ScuoleImportOptions,
  ) {}

  /**
   * `fetcher` (solo test) sostituisce il download: per una sorgente SPARQL e'
   * chiamato una volta per query, con l'URL completo di `query=`.
   */
  async run(trigger: ImportTrigger, fetcher?: (url: string) => Promise<Buffer>): Promise<ImportOutcome> {
    const fetch =
      fetcher ??
      ((url: string) =>
        safeFetch(url, {
          ...MIUR_FETCH_DEFAULTS,
          internalAllow: this.opts.internalAllow,
          ...(isSparqlSource(url) ? { accept: SPARQL_ACCEPT } : {}),
        }));
    // Advisory lock di sessione: acquisito e rilasciato sulla STESSA connessione.
    const qr = this.ds.createQueryRunner();
    let broken: Error | undefined;
    await qr.connect();
    try {
      const [{ locked }] = (await qr.query('select pg_try_advisory_lock(hashtext($1)) as locked', [LOCK_KEY])) as [
        { locked: boolean },
      ];
      if (!locked) return await this.recordLocked(qr, trigger);
      try {
        return await this.runLocked(qr, trigger, fetch);
      } finally {
        // Best effort: non maschera l'esito. Se lo sblocco fallisce la connessione
        // viene distrutta (il lock di sessione cade con lei) invece di tornare al pool.
        try {
          await qr.query('select pg_advisory_unlock(hashtext($1))', [LOCK_KEY]);
        } catch (err) {
          broken = err instanceof Error ? err : new Error(String(err));
          this.logger.error(`rilascio del lock import fallito, connessione scartata: ${broken.message}`);
        }
      }
    } finally {
      await this.releaseRunner(qr, broken);
    }
  }

  /**
   * Con `broken` la connessione e' restituita al pool con errore: pg-pool la
   * chiude invece di riusarla. `release(err)` non e' esposto dai tipi TypeORM.
   */
  private async releaseRunner(qr: QueryRunner, broken: Error | undefined): Promise<void> {
    try {
      const destroy = (qr as unknown as { releasePostgresConnection?: (err: Error) => Promise<void> })
        .releasePostgresConnection;
      if (broken !== undefined && typeof destroy === 'function') await destroy.call(qr, broken);
      else await qr.release();
    } catch (err) {
      this.logger.error(`rilascio della connessione fallito: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Un import interrotto (crash, kill) lascia versioni in staging e run
   * `running`: col lock acquisito nessun altro import e' in corso, quindi si
   * chiudono come failed e le righe di staging si cancellano.
   */
  private async recoverInterrupted(qr: QueryRunner): Promise<void> {
    await qr.query(
      `update import_runs set status = 'failed', finished_at = now(), error = 'interrotto'
        where dataset = $1 and status = 'running'`,
      [DATASET],
    );
    // UPDATE via TypeORM ritorna [righe, conteggio].
    const [stale] = (await qr.query(
      `update dataset_versions set status = 'failed', error = 'interrotto', row_count = 0
        where dataset = $1 and status = 'staging' returning id`,
      [DATASET],
    )) as [{ id: string }[], number];
    if (stale.length > 0) {
      await qr.query('delete from scuole where version_id = any($1::uuid[])', [stale.map((v) => v.id)]);
    }
  }

  private async recordLocked(qr: QueryRunner, trigger: ImportTrigger): Promise<ImportOutcome> {
    const error = 'import già in corso';
    const [run] = (await qr.query(
      `insert into import_runs (dataset, trigger, status, finished_at, error) values ($1, $2, 'failed', now(), $3) returning id`,
      [DATASET, trigger, error],
    )) as [{ id: string }];
    return { status: 'failed', runId: run.id, versionId: null, rows: 0, error, errorKind: 'locked' };
  }

  private async runLocked(
    qr: QueryRunner,
    trigger: ImportTrigger,
    fetch: (url: string) => Promise<Buffer>,
  ): Promise<ImportOutcome> {
    await this.recoverInterrupted(qr);
    const [run] = (await qr.query(
      `insert into import_runs (dataset, trigger, status) values ($1, $2, 'running') returning id`,
      [DATASET, trigger],
    )) as [{ id: string }];
    const runId = run.id;
    let versionId: string | null = null;
    try {
      const sources = (await qr.query('select url, enabled, min_ratio from dataset_sources where dataset = $1', [
        DATASET,
      ])) as Source[];
      const source = sources[0];
      if (source === undefined) throw new ImportFailure(undefined, 'sorgente scuole non configurata');
      if (!source.enabled) throw new ImportFailure(undefined, 'sorgente scuole disabilitata');
      validateSourceUrl(source.url, this.opts.internalAllow);

      const rows = isSparqlSource(source.url)
        ? dedupe(await fetchMiurSparqlRecords(source.url, fetch))
        : parse(await fetch(source.url));
      if (rows.length === 0) throw new ImportFailure('empty', 'nessuna riga valida nel dataset');
      const hash = contentHash(rows);

      // Contenuto gia' noto: nessuna nuova versione (niente rotazione delle versioni utili
      // al rollback, nessuna riattivazione di un contenuto annullato).
      const known = await this.versions.classifyContent(DATASET, hash);
      if (known.outcome !== 'new') {
        const status = known.outcome;
        if (status === 'unchanged') await this.versions.supersedePending(DATASET);
        await qr.query(
          `update import_runs set status = $2, finished_at = now(), rows = $3, version_id = $4, error = $5 where id = $1`,
          [runId, status, rows.length, known.activeVersionId, status === 'rejected' ? REJECTED_ERROR : null],
        );
        return { status, runId, versionId: known.activeVersionId, rows: rows.length };
      }

      // La versione nasce solo dopo download e parsing riusciti.
      const [version] = (await qr.query(
        `insert into dataset_versions (dataset, status, source_url, content_hash) values ($1, 'staging', $2, $3) returning id`,
        [DATASET, source.url, hash],
      )) as [{ id: string }];
      versionId = version.id;
      await this.insertRows(qr, versionId, rows);

      const status = await this.versions.activateOrPend(DATASET, versionId, rows.length, Number(source.min_ratio));
      if (status === 'rejected') {
        // Rollback concorrente: activateOrPend ha gia' messo la versione in failed, senza righe.
        await qr.query(
          `update import_runs set status = 'rejected', finished_at = now(), rows = $2, version_id = $3, error = $4 where id = $1`,
          [runId, rows.length, versionId, REJECTED_ERROR],
        );
        await this.prune();
        return { status, runId, versionId, rows: rows.length };
      }
      await qr.query(
        `update import_runs set status = $2, finished_at = now(), rows = $3, version_id = $4 where id = $1`,
        [runId, status, rows.length, versionId],
      );
      // Dopo l'aggiornamento del run: la pulizia non tocca mai la versione appena creata.
      await this.prune();
      return { status, runId, versionId, rows: rows.length };
    } catch (err) {
      const failure = classify(err);
      if (failure.kind === undefined && !(err instanceof ImportFailure)) {
        this.logger.error(`import scuole fallito: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      }
      await this.fail(qr, runId, versionId, failure.message);
      await this.prune();
      return {
        status: 'failed',
        runId,
        versionId,
        rows: 0,
        error: failure.message,
        ...(failure.kind !== undefined ? { errorKind: failure.kind } : {}),
        ...(failure.reason !== undefined ? { errorReason: failure.reason } : {}),
      };
    }
  }

  /** Righe di staging cancellate, versione failed, run chiuso; l'attiva non si tocca. */
  private async fail(qr: QueryRunner, runId: string, versionId: string | null, error: string): Promise<void> {
    if (versionId !== null) {
      // Solo una versione ancora in staging: se l'errore arriva dopo l'attivazione
      // (o la messa in attesa) la versione e le sue righe restano valide.
      // UPDATE via TypeORM ritorna [righe, conteggio].
      const [, marked] = (await qr.query(
        `update dataset_versions set status = 'failed', error = $2, row_count = 0
          where id = $1 and status = 'staging' returning id`,
        [versionId, error],
      )) as [unknown[], number];
      if (marked > 0) await qr.query('delete from scuole where version_id = $1', [versionId]);
    }
    await qr.query(
      `update import_runs set status = 'failed', finished_at = now(), error = $2, rows = 0, version_id = $3 where id = $1`,
      [runId, error, versionId],
    );
  }

  /** Inserimento a lotti in transazione: la versione ha tutte le righe o nessuna. */
  private async insertRows(qr: QueryRunner, versionId: string, rows: readonly ScuolaRow[]): Promise<void> {
    await qr.startTransaction();
    try {
      for (let i = 0; i < rows.length; i += BATCH) {
        const batch = rows.slice(i, i + BATCH);
        const width = COLUMNS.length + 1;
        const values: string[] = [];
        const params: string[] = [];
        batch.forEach((row, r) => {
          const base = r * width;
          values.push(`(${Array.from({ length: width }, (_, c) => `$${base + c + 1}`).join(', ')})`);
          params.push(versionId, ...COLUMNS.map((c) => row[c]));
        });
        await qr.query(`insert into scuole (version_id, ${COLUMNS.join(', ')}) values ${values.join(', ')}`, params);
      }
      await qr.query('update dataset_versions set row_count = $2 where id = $1', [versionId, rows.length]);
      await qr.commitTransaction();
    } catch (err) {
      await qr.rollbackTransaction();
      throw err;
    }
  }

  /** `datasets.keepVersions` come intero >= 2 (attiva + almeno una per il rollback). */
  private async keepVersions(): Promise<number> {
    const n = Number(await this.settings.get<unknown>('datasets.keepVersions'));
    return Number.isFinite(n) ? Math.max(MIN_KEEP_VERSIONS, Math.floor(n)) : SETTING_DEFAULTS['datasets.keepVersions'];
  }

  /** La pulizia non deve far fallire un import gia' attivato. */
  private async prune(): Promise<void> {
    try {
      await this.versions.prune(DATASET, await this.keepVersions());
    } catch (err) {
      this.logger.warn(`pulizia versioni scuole fallita: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * sha-256 delle righe normalizzate in ordine deterministico (codice_scuola,
 * colonne nell'ordine di COLUMNS): lo stesso contenuto da' lo stesso hash
 * indipendentemente dall'ordine dei record o dalla formattazione del JSON.
 */
export function contentHash(rows: readonly ScuolaRow[]): string {
  const sorted = [...rows].sort((a, b) => (a.codice_scuola < b.codice_scuola ? -1 : a.codice_scuola > b.codice_scuola ? 1 : 0));
  const h = createHash('sha256');
  for (const row of sorted) h.update(`${JSON.stringify(COLUMNS.map((c) => row[c]))}\n`);
  return h.digest('hex');
}

/** File JSON MIUR → righe normalizzate, deduplicate per codice_scuola (ultimo vince). */
function parse(body: Buffer): ScuolaRow[] {
  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    // Il messaggio di JSON.parse cita il body: non va propagato.
    throw new ImportFailure('format', 'JSON non valido');
  }
  return dedupe(extractMiurRecords(json));
}

/** Record MIUR (file o SPARQL) → righe normalizzate, deduplicate per codice_scuola (ultimo vince). */
function dedupe(records: readonly unknown[]): ScuolaRow[] {
  const byCode = new Map<string, ScuolaRow>();
  for (const raw of records) {
    const row = normalizeMiurScuola(raw);
    if (row === null) continue;
    byCode.delete(row.codice_scuola);
    byCode.set(row.codice_scuola, row);
  }
  return [...byCode.values()];
}
