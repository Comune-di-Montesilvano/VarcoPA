/** URL del Postgres di test; fallisce subito con un messaggio chiaro se manca. */
export function requireTestDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      'TEST_DATABASE_URL non impostata: gli spec *.integration.spec.ts richiedono un Postgres di test ' +
        '(in dev: docker compose run --rm backend pnpm test:integration)',
    );
  }
  return url;
}
