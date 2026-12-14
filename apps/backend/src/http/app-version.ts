/** Forma ammessa: tag di release (v1.2.3, anche con suffisso) o "dev". */
const VERSION_PATTERN = /^v?\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/;

/**
 * Versione dell'applicazione: APP_VERSION iniettata in build dall'immagine
 * (build-arg di release.yml = tag di release, anche nei rebuild di latest),
 * altrimenti "dev". Un valore inatteso diventa "dev": mai testo arbitrario
 * nelle risposte.
 */
export function appVersion(env: NodeJS.ProcessEnv = process.env): string {
  const v = env['APP_VERSION']?.trim() ?? '';
  return VERSION_PATTERN.test(v) ? v : 'dev';
}
