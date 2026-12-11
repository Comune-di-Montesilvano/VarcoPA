import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Sessioni admin: ultimo accesso per la scadenza di inattivita' (30 min) e
 * ruolo vincolato ai valori ammessi.
 */
export class AdminSessionsIdle1800000000002 implements MigrationInterface {
  name = 'AdminSessionsIdle1800000000002';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE admin_sessions ADD COLUMN last_seen_at timestamptz NOT NULL DEFAULT now()`);
    await q.query(`ALTER TABLE admin_sessions ADD CONSTRAINT admin_sessions_role_check CHECK (role IN ('admin','viewer'))`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE admin_sessions DROP CONSTRAINT IF EXISTS admin_sessions_role_check`);
    await q.query(`ALTER TABLE admin_sessions DROP COLUMN IF EXISTS last_seen_at`);
  }
}
