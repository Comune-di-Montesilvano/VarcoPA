import type { MigrationInterface, QueryRunner } from 'typeorm';

const BASE = `'no_key','unknown_key','origin_not_allowed','bad_path','method_not_allowed','not_found','rate_limited','login_failed','legacy'`;

/**
 * Rifiuti del listener admin (spec §5.4.2-bis): ruolo non ammesso o scope
 * sconosciuto (forbidden_role) e body non valido (bad_request).
 */
export class ObservationKindsAdmin1800000000003 implements MigrationInterface {
  name = 'ObservationKindsAdmin1800000000003';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE access_observations DROP CONSTRAINT access_observations_kind_check`);
    await q.query(
      `ALTER TABLE access_observations ADD CONSTRAINT access_observations_kind_check CHECK (kind IN (${BASE},'forbidden_role','bad_request'))`,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DELETE FROM access_observations WHERE kind IN ('forbidden_role','bad_request')`);
    await q.query(`ALTER TABLE access_observations DROP CONSTRAINT access_observations_kind_check`);
    await q.query(`ALTER TABLE access_observations ADD CONSTRAINT access_observations_kind_check CHECK (kind IN (${BASE}))`);
  }
}
