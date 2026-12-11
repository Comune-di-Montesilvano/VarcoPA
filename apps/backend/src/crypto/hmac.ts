import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** HMAC-SHA-384 (48 byte) su dati UTF-8 (spec §5.4.1: token di sessione, hash API key). */
export function hmacSha384(key: Buffer, data: string): Buffer {
  return createHmac('sha384', key).update(data, 'utf8').digest();
}

// Chiave effimera di processo: serve solo a portare i due input a lunghezza fissa.
const COMPARE_KEY = randomBytes(48);

/**
 * Confronto a tempo costante di due stringhe. Entrambe passano per HMAC con
 * una chiave casuale: i digest hanno sempre 48 byte, quindi niente eccezioni
 * ne' short-circuit sulla lunghezza.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  return timingSafeEqual(hmacSha384(COMPARE_KEY, a), hmacSha384(COMPARE_KEY, b));
}
