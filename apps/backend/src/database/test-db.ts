import { randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';

/**
 * Crea un database vuoto `<prefix>_<random>` sullo stesso server di `adminUrl`
 * (serve solo per CREATE/DROP DATABASE) e ritorna il suo URL con la funzione
 * che lo droppa. Per i test di integrazione che partono da schema vuoto.
 */
export async function createTempDatabase(
  adminUrl: string,
  prefix: string,
): Promise<{ url: string; drop(): Promise<void> }> {
  if (!/^[a-z][a-z0-9_]*$/.test(prefix)) throw new Error('createTempDatabase: invalid prefix');
  const name = `${prefix}_${randomBytes(6).toString('hex')}`;
  const admin = await new DataSource({ type: 'postgres', url: adminUrl }).initialize();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } catch (err) {
    await admin.destroy();
    throw err;
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    drop: async () => {
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await admin.destroy();
      }
    },
  };
}
