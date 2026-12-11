import type { DataSource, EntityManager } from 'typeorm';
import { AdminAuditService } from '../admin/audit/admin-audit.service.js';

/** Tabella delle righe versionate di ciascun dataset (FK version_id ON DELETE CASCADE). */
const ROW_TABLES: Readonly<Record<string, string>> = { scuole: 'scuole' };

/** not_found: versione inesistente; conflict: stato che non consente l'operazione. */
export type DatasetVersionErrorKind = 'not_found' | 'conflict';

export class DatasetVersionError extends Error {
  constructor(
    message: string,
    public readonly kind: DatasetVersionErrorKind = 'conflict',
  ) {
    super(message);
    this.name = 'DatasetVersionError';
  }
}

export function rowTable(dataset: string): string {
  const table = ROW_TABLES[dataset];
  if (table === undefined) throw new DatasetVersionError(`dataset sconosciuto: ${dataset}`);
  return table;
}

interface VersionRow {
  id: string;
  status: string;
}

/**
 * Versioni di un dataset e puntatore `dataset_active`. Ogni cambio del
 * puntatore avviene in una transazione serializzata per dataset
 * (advisory lock di transazione): le letture pubbliche vedono sempre una
 * versione completa, mai un TRUNCATE.
 */
export class DatasetVersionsService {
  private readonly auditLog: AdminAuditService;

  constructor(private readonly ds: DataSource) {
    this.auditLog = new AdminAuditService(ds);
  }

  async activeVersionId(dataset: string): Promise<string | null> {
    const rows: { version_id: string }[] = await this.ds.query(
      'select version_id from dataset_active where dataset = $1',
      [dataset],
    );
    return rows[0]?.version_id ?? null;
  }

  /** staging o pending_confirmation → active; l'attiva precedente diventa superseded. */
  async activate(dataset: string, versionId: string): Promise<void> {
    await this.inLock(dataset, (m) => this.activateIn(m, dataset, versionId, ['staging', 'pending_confirmation']));
  }

  /**
   * Esito di un import: confronto con la soglia e attivazione (o messa in
   * attesa di conferma) nella stessa transazione serializzata, cosi' la
   * versione attiva usata come riferimento non puo' cambiare nel frattempo.
   * La versione deve essere in staging.
   */
  async activateOrPend(
    dataset: string,
    versionId: string,
    rows: number,
    minRatio: number,
  ): Promise<'succeeded' | 'pending_confirmation'> {
    return this.inLock(dataset, async (m) => {
      const active: { row_count: number }[] = await m.query(
        `select v.row_count from dataset_active a join dataset_versions v on v.id = a.version_id where a.dataset = $1`,
        [dataset],
      );
      const activeRows = active[0]?.row_count;
      if (activeRows !== undefined && rows < activeRows * minRatio) {
        // UPDATE via TypeORM ritorna [righe, conteggio].
        const [, n] = (await m.query(
          `update dataset_versions set status = 'pending_confirmation' where id = $1 and dataset = $2 and status = 'staging'`,
          [versionId, dataset],
        )) as [unknown[], number];
        if (n !== 1) throw new DatasetVersionError('versione non in staging');
        await this.failStalePending(m, dataset, versionId);
        return 'pending_confirmation';
      }
      await this.activateIn(m, dataset, versionId, ['staging']);
      return 'succeeded';
    });
  }

  /** Conferma admin di una versione sotto soglia: pending_confirmation → active. */
  async confirm(dataset: string, versionId: string, actor: string): Promise<void> {
    await this.inLock(dataset, async (m) => {
      const before = await this.activeIn(m, dataset);
      await this.activateIn(m, dataset, versionId, ['pending_confirmation']);
      await this.audit(m, actor, 'dataset.confirm', dataset, before, versionId);
    });
  }

  /**
   * Riattiva la versione superseded piu' recente tra quelle create prima
   * dell'attiva corrente; ritorna il suo id. Lancia se non ce n'e' una.
   */
  async rollback(dataset: string, actor: string): Promise<string> {
    return this.inLock(dataset, async (m) => {
      const current = await this.activeIn(m, dataset);
      if (current === null) throw new DatasetVersionError('nessuna versione attiva');
      const rows: { id: string }[] = await m.query(
        `select v.id from dataset_versions v
          where v.dataset = $1 and v.status = 'superseded'
            and v.created_at < (select created_at from dataset_versions where id = $2)
          order by v.created_at desc limit 1`,
        [dataset, current],
      );
      const target = rows[0]?.id;
      if (target === undefined) throw new DatasetVersionError('nessuna versione precedente per il rollback');
      await this.activateIn(m, dataset, target, ['superseded']);
      await this.audit(m, actor, 'dataset.rollback', dataset, current, target);
      return target;
    });
  }

  /**
   * Cancella (righe incluse) le versioni oltre le `keep` piu' recenti, senza
   * mai toccare l'attiva, le versioni in staging (import in corso) o quelle in
   * attesa di conferma admin. Le versioni fallite (gia' senza righe) si contano a
   * parte, cosi' una serie di import falliti non elimina le versioni utili al
   * rollback. Ritorna il numero di versioni cancellate.
   */
  async prune(dataset: string, keep: number): Promise<number> {
    const k = Math.max(1, Math.floor(keep));
    return this.inLock(dataset, async (m) => {
      const doomed: { id: string }[] = await m.query(
        `select id from (
           select v.id, v.status = 'failed' as failed, row_number() over (
                    partition by (v.status = 'failed') order by v.created_at desc, v.id desc) as rn
             from dataset_versions v
            where v.dataset = $1
              and v.status not in ('staging', 'pending_confirmation')
              and v.id is distinct from (select version_id from dataset_active where dataset = $1)
         ) ranked where rn > case when failed then $3::int else $2::int end`,
        // L'attiva e' esclusa dal ranking: tra le non fallite se ne tengono keep - 1 oltre all'attiva.
        [dataset, k - 1, k],
      );
      if (doomed.length === 0) return 0;
      const ids = doomed.map((d) => d.id);
      await m.query('update import_runs set version_id = null where version_id = any($1::uuid[])', [ids]);
      await m.query('delete from dataset_versions where id = any($1::uuid[])', [ids]);
      return ids.length;
    });
  }

  private async inLock<T>(dataset: string, fn: (m: EntityManager) => Promise<T>): Promise<T> {
    return this.ds.transaction(async (m) => {
      await m.query('select pg_advisory_xact_lock(hashtext($1))', [`dataset-versions:${dataset}`]);
      return fn(m);
    });
  }

  private async activeIn(m: EntityManager, dataset: string): Promise<string | null> {
    const rows: { version_id: string }[] = await m.query('select version_id from dataset_active where dataset = $1', [
      dataset,
    ]);
    return rows[0]?.version_id ?? null;
  }

  private async activateIn(m: EntityManager, dataset: string, versionId: string, from: string[]): Promise<void> {
    const rows: VersionRow[] = await m.query('select id, status from dataset_versions where id = $1 and dataset = $2', [
      versionId,
      dataset,
    ]);
    const v = rows[0];
    if (v === undefined) throw new DatasetVersionError('versione inesistente', 'not_found');
    if (!from.includes(v.status)) throw new DatasetVersionError(`versione in stato ${v.status}: non attivabile`);

    const previous = await this.activeIn(m, dataset);
    if (previous !== null && previous !== versionId) {
      await m.query(`update dataset_versions set status = 'superseded' where id = $1`, [previous]);
    }
    await m.query(`update dataset_versions set status = 'active', activated_at = now() where id = $1`, [versionId]);
    await m.query(
      `insert into dataset_active (dataset, version_id) values ($1, $2)
       on conflict (dataset) do update set version_id = excluded.version_id`,
      [dataset, versionId],
    );
    await this.failStalePending(m, dataset, versionId);
  }

  /**
   * Le versioni in attesa di conferma piu' vecchie di `newer` non vanno piu'
   * confermate (riporterebbero dati vecchi): diventano failed, righe rimosse.
   */
  private async failStalePending(m: EntityManager, dataset: string, newer: string): Promise<void> {
    // UPDATE via TypeORM ritorna [righe, conteggio].
    const [stale] = (await m.query(
      `update dataset_versions set status = 'failed', error = 'superata da un import successivo'
        where dataset = $1 and status = 'pending_confirmation' and id <> $2
          and created_at <= (select created_at from dataset_versions where id = $2)
        returning id`,
      [dataset, newer],
    )) as [{ id: string }[], number];
    if (stale.length > 0) {
      await m.query(`delete from ${rowTable(dataset)} where version_id = any($1::uuid[])`, [stale.map((s) => s.id)]);
    }
  }

  private async audit(
    m: EntityManager,
    actor: string,
    action: string,
    dataset: string,
    before: string | null,
    after: string,
  ): Promise<void> {
    await this.auditLog.log({ actor, action, target: dataset, before: { versionId: before }, after: { versionId: after } }, m);
  }
}
