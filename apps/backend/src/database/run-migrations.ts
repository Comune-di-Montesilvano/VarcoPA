import type { DataSource } from 'typeorm';

const MIGRATIONS_LOCK = 'varcopa:migrations';

/**
 * Migrazioni serializzate tra processi (api e worker partono insieme):
 * TypeORM non prende lock. Advisory lock di sessione acquisito e rilasciato
 * sulla stessa connessione dedicata.
 */
export async function runMigrationsLocked(ds: DataSource): Promise<void> {
  const qr = ds.createQueryRunner();
  await qr.connect();
  try {
    await qr.query('select pg_advisory_lock(hashtext($1))', [MIGRATIONS_LOCK]);
    try {
      await ds.runMigrations();
    } finally {
      await qr.query('select pg_advisory_unlock(hashtext($1))', [MIGRATIONS_LOCK]);
    }
  } finally {
    await qr.release();
  }
}
