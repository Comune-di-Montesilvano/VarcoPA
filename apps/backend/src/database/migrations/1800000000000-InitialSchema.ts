import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Schema fase 1, scritto a mano (synchronize e' sempre false). */
export class InitialSchema1800000000000 implements MigrationInterface {
  name = 'InitialSchema1800000000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE app_settings (
      key text PRIMARY KEY,
      value jsonb NOT NULL,
      encrypted boolean NOT NULL DEFAULT false,
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by text
    )`);
    await q.query(`CREATE TABLE dataset_sources (
      dataset text PRIMARY KEY,
      url text NOT NULL,
      cron text NOT NULL,
      enabled boolean NOT NULL DEFAULT true,
      min_ratio numeric NOT NULL DEFAULT 0.9
    )`);
    await q.query(`CREATE TABLE dataset_versions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      dataset text NOT NULL,
      status text NOT NULL CHECK (status IN ('staging','pending_confirmation','active','superseded','failed')),
      row_count int NOT NULL DEFAULT 0,
      source_url text,
      error text,
      created_at timestamptz NOT NULL DEFAULT now(),
      activated_at timestamptz
    )`);
    await q.query(`CREATE INDEX dataset_versions_dataset_idx ON dataset_versions (dataset, created_at)`);
    await q.query(`CREATE TABLE dataset_active (
      dataset text PRIMARY KEY,
      version_id uuid NOT NULL REFERENCES dataset_versions (id)
    )`);
    await q.query(`CREATE TABLE import_runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      dataset text NOT NULL,
      trigger text NOT NULL CHECK (trigger IN ('cron','manual')),
      status text NOT NULL CHECK (status IN ('running','succeeded','pending_confirmation','failed')),
      started_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      rows int,
      error text,
      version_id uuid REFERENCES dataset_versions (id)
    )`);
    await q.query(`CREATE INDEX import_runs_dataset_idx ON import_runs (dataset, started_at)`);
    await q.query(`CREATE TABLE scuole (
      version_id uuid NOT NULL REFERENCES dataset_versions (id) ON DELETE CASCADE,
      codice_scuola text NOT NULL,
      nome_scuola text NOT NULL,
      codice_istituto_riferimento text,
      denominazione_istituto text,
      grado_istruzione text,
      comune text,
      provincia text,
      regione text,
      indirizzo text,
      email text,
      sede_direttivo text,
      PRIMARY KEY (version_id, codice_scuola)
    )`);
    await q.query(`CREATE INDEX scuole_version_nome_idx ON scuole (version_id, nome_scuola)`);
    await q.query(`CREATE TABLE public_keys (
      id text PRIMARY KEY,
      name text NOT NULL,
      secret_enc text NOT NULL,
      origins text[] NOT NULL DEFAULT '{}',
      allow_server boolean NOT NULL DEFAULT false,
      status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
      created_by text,
      created_at timestamptz NOT NULL DEFAULT now(),
      revoked_at timestamptz,
      last_used_at timestamptz
    )`);
    await q.query(`CREATE TABLE access_observations (
      id bigserial PRIMARY KEY,
      surface text NOT NULL CHECK (surface IN ('public','private','admin')),
      kind text NOT NULL CHECK (kind IN ('no_key','unknown_key','origin_not_allowed','bad_path','method_not_allowed','not_found','rate_limited','login_failed','legacy')),
      status int NOT NULL,
      key_id text,
      origin text NOT NULL DEFAULT '' CHECK (char_length(origin) <= 255),
      referer text NOT NULL DEFAULT '' CHECK (char_length(referer) <= 512),
      path text NOT NULL DEFAULT '' CHECK (char_length(path) <= 200),
      ip_trunc text NOT NULL DEFAULT '' CHECK (char_length(ip_trunc) <= 64),
      user_agent text NOT NULL DEFAULT '' CHECK (char_length(user_agent) <= 200),
      day date NOT NULL,
      count bigint NOT NULL DEFAULT 1,
      first_seen timestamptz NOT NULL DEFAULT now(),
      last_seen timestamptz NOT NULL DEFAULT now()
    )`);
    // Chiave di dedup con espressione: deve essere un UNIQUE INDEX, non un vincolo di tabella.
    await q.query(`CREATE UNIQUE INDEX access_observations_dedup_idx ON access_observations
      (surface, kind, status, coalesce(key_id, ''), origin, referer, path, ip_trunc, user_agent, day)`);
    await q.query(`CREATE INDEX access_observations_day_idx ON access_observations (day)`);
    await q.query(`CREATE TABLE admin_audit (
      id bigserial PRIMARY KEY,
      at timestamptz NOT NULL DEFAULT now(),
      actor text NOT NULL,
      action text NOT NULL,
      target text,
      before jsonb,
      after jsonb
    )`);
    await q.query(`CREATE INDEX admin_audit_at_idx ON admin_audit (at)`);
    await q.query(`CREATE TABLE admin_sessions (
      id_hash bytea PRIMARY KEY,
      username text NOT NULL,
      role text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      revoked_at timestamptz
    )`);
    await q.query(`CREATE INDEX admin_sessions_expires_idx ON admin_sessions (expires_at)`);
  }

  async down(q: QueryRunner): Promise<void> {
    for (const t of [
      'admin_sessions',
      'admin_audit',
      'access_observations',
      'public_keys',
      'scuole',
      'import_runs',
      'dataset_active',
      'dataset_versions',
      'dataset_sources',
      'app_settings',
    ]) {
      await q.query(`DROP TABLE IF EXISTS ${t}`);
    }
  }
}
