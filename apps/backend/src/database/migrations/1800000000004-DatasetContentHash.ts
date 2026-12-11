import type { MigrationInterface, QueryRunner } from 'typeorm';

const RUN_STATUSES = `'running','succeeded','pending_confirmation','failed'`;

/**
 * Impronta del contenuto per versione (sha-256 delle righe normalizzate, in
 * ordine deterministico; null per le versioni gia' esistenti), impronte
 * rifiutate da un rollback e due nuovi esiti di import:
 * - unchanged: contenuto identico alla versione attiva, nessuna nuova versione;
 * - rejected: contenuto identico a una versione annullata con un rollback.
 */
export class DatasetContentHash1800000000004 implements MigrationInterface {
  name = 'DatasetContentHash1800000000004';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE dataset_versions ADD COLUMN content_hash text`);
    await q.query(`CREATE TABLE dataset_rejected_hashes (
      dataset text NOT NULL,
      content_hash text NOT NULL,
      version_id uuid,
      rejected_at timestamptz NOT NULL DEFAULT now(),
      rejected_by text,
      PRIMARY KEY (dataset, content_hash)
    )`);
    await q.query(`ALTER TABLE import_runs DROP CONSTRAINT import_runs_status_check`);
    await q.query(
      `ALTER TABLE import_runs ADD CONSTRAINT import_runs_status_check CHECK (status IN (${RUN_STATUSES},'unchanged','rejected'))`,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DELETE FROM import_runs WHERE status IN ('unchanged','rejected')`);
    await q.query(`ALTER TABLE import_runs DROP CONSTRAINT import_runs_status_check`);
    await q.query(`ALTER TABLE import_runs ADD CONSTRAINT import_runs_status_check CHECK (status IN (${RUN_STATUSES}))`);
    await q.query(`DROP TABLE dataset_rejected_hashes`);
    await q.query(`ALTER TABLE dataset_versions DROP COLUMN content_hash`);
  }
}
