/**
 * Controllo della request-target grezza (spec §5.1): si rifiuta, non si
 * normalizza. Il proxy ha gia' instradato secondo la sua interpretazione del
 * path; decodificare o normalizzare qui aprirebbe un bypass.
 *
 * Opera su `req.originalUrl` cosi' come arriva da Node (nessuna decodifica);
 * solo il path, prima di `?`, e' soggetto al controllo.
 */

/** Sequenze vietate ovunque nel path (confronto case-insensitive per le %xx). */
const FORBIDDEN = [
  '%2e', // "." codificato: segmenti punto nascosti
  '%2f', // "/" codificato
  '%5c', // "\" codificato
  '%00', // NUL
  '%25', // "%" codificato: doppia codifica
  '\\',
  ';', // parametri di path (matrix): interpretati in modo diverso dai proxy
  '//',
];

/** Ogni "%" deve introdurre esattamente due cifre esadecimali. */
const MALFORMED_PERCENT = /%(?![0-9a-fA-F]{2})/;

/** Byte di controllo codificati (%01-%1f, %7f) e lead byte UTF-8 overlong (%c0, %c1). */
const FORBIDDEN_ENCODED = /%(?:[01][0-9a-f]|7f|c[01])/i;

export function isCanonicalRequestTarget(raw: string): boolean {
  // origin-form obbligatoria: absolute-form ("http://..."), asterisk-form ("*")
  // e path relativi non iniziano con "/".
  if (!raw.startsWith('/')) return false;
  // Il frammento non viaggia mai in una request-target valida.
  if (raw.includes('#')) return false;

  const q = raw.indexOf('?');
  const path = q === -1 ? raw : raw.slice(0, q);
  const lower = path.toLowerCase();

  if (FORBIDDEN.some((s) => lower.includes(s))) return false;
  if (MALFORMED_PERCENT.test(path) || FORBIDDEN_ENCODED.test(path)) return false;

  // Segmenti "." e ".." letterali (le forme codificate sono gia' escluse da %2e).
  return path.split('/').every((seg) => seg !== '.' && seg !== '..');
}
