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

export function isCanonicalRequestTarget(raw: string): boolean {
  // origin-form obbligatoria: absolute-form ("http://..."), asterisk-form ("*")
  // e path relativi non iniziano con "/".
  if (!raw.startsWith('/')) return false;

  const q = raw.indexOf('?');
  const path = q === -1 ? raw : raw.slice(0, q);
  const lower = path.toLowerCase();

  if (FORBIDDEN.some((s) => lower.includes(s))) return false;
  if (MALFORMED_PERCENT.test(path)) return false;

  // Segmenti "." e ".." letterali (le forme codificate sono gia' escluse da %2e).
  return path.split('/').every((seg) => seg !== '.' && seg !== '..');
}
