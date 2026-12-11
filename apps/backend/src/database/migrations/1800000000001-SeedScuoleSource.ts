import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Sorgente iniziale del dataset scuole: URL MIUR corrente (dal legacy
 * api/scuole.php), aggiornamento giornaliero alle 03:00 Europe/Rome, soglia
 * 90%. Modificabile poi dall'admin; non sovrascrive una riga gia' presente.
 */
export class SeedScuoleSource1800000000001 implements MigrationInterface {
  name = 'SeedScuoleSource1800000000001';

  async up(q: QueryRunner): Promise<void> {
    await q.query(
      `INSERT INTO dataset_sources (dataset, url, cron, enabled, min_ratio)
       VALUES ('scuole', $1, '0 3 * * *', true, 0.9)
       ON CONFLICT (dataset) DO NOTHING`,
      ['https://dati.istruzione.it/opendata/opendata/catalogo/elements1/SCUANAGRAFESTAT20262720260901.json'],
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DELETE FROM dataset_sources WHERE dataset = 'scuole'`);
  }
}
