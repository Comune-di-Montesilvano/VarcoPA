import type { MigrationInterface, QueryRunner } from 'typeorm';

export const SCUOLE_SEED_JSON_URL =
  'https://dati.istruzione.it/opendata/opendata/catalogo/elements1/SCUANAGRAFESTAT20262720260901.json';
export const SCUOLE_SPARQL_URL = 'https://dati.istruzione.it/opendata/SCUANAGRAFESTAT/query';
const SEED_CRON = '0 3 * * *';
/** Ogni lunedi' alle 3: il MIUR pubblica l'anagrafe una volta l'anno, con rare rettifiche. */
export const SCUOLE_SPARQL_CRON = '0 3 * * 1';

/**
 * La sorgente scuole passa dal file JSON datato all'endpoint SPARQL del MIUR,
 * che segue da solo l'anno scolastico corrente, con import settimanale (l'import
 * SPARQL sono ~50 query: niente carico quotidiano per dati che cambiano di rado).
 * Solo se l'URL e' ancora quello seminato: una sorgente scelta dall'admin non si
 * tocca; il cron cambia solo se e' ancora quello seminato.
 */
export class ScuoleSparqlSource1800000000005 implements MigrationInterface {
  name = 'ScuoleSparqlSource1800000000005';

  async up(q: QueryRunner): Promise<void> {
    await q.query(
      `UPDATE dataset_sources
          SET url = $2, cron = CASE WHEN cron = $3 THEN $4 ELSE cron END
        WHERE dataset = 'scuole' AND url = $1`,
      [SCUOLE_SEED_JSON_URL, SCUOLE_SPARQL_URL, SEED_CRON, SCUOLE_SPARQL_CRON],
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(
      `UPDATE dataset_sources
          SET url = $2, cron = CASE WHEN cron = $4 THEN $3 ELSE cron END
        WHERE dataset = 'scuole' AND url = $1`,
      [SCUOLE_SPARQL_URL, SCUOLE_SEED_JSON_URL, SEED_CRON, SCUOLE_SPARQL_CRON],
    );
  }
}
