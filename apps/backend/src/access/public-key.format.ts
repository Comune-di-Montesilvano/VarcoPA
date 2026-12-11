import { randomBytes } from 'node:crypto';

/** Chiave inviata in X-Api-Key: "vpa1p.<id>.<segreto>" (pubblica) o "vpa1s.<id>.<segreto>" (privata, fase 3). */
export interface ParsedKey {
  kind: 'public' | 'private';
  id: string;
  secret: string;
}

const ID_BYTES = 10; // 80 bit → 16 caratteri base32 esatti
const SECRET_BYTES = 32; // 256 bit → 43 caratteri base64url senza padding
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** Lunghezza esatta del token: il pattern non viene mai provato su stringhe piu' lunghe. */
const TOKEN_LENGTH = 'vpa1p.'.length + 16 + 1 + 43;
const TOKEN_PATTERN = /^vpa1([ps])\.([A-Z2-7]{16})\.([A-Za-z0-9_-]{43})$/;

/** Base32 RFC 4648 senza padding (input multiplo di 5 byte). */
function base32(buf: Buffer): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

/**
 * Parsing stretto della chiave: formato, alfabeti e lunghezze esatti, segreto
 * in base64url canonico. Qualunque altra cosa → null (fail-closed).
 */
export function parseApiKey(raw: string | undefined): ParsedKey | null {
  if (typeof raw !== 'string' || raw.length !== TOKEN_LENGTH) return null;
  const m = TOKEN_PATTERN.exec(raw);
  if (!m) return null;
  const [, kind, id = '', secret = ''] = m;
  // 43 caratteri codificano 258 bit: i 2 bit di coda devono essere zero (forma canonica).
  if (Buffer.from(secret, 'base64url').toString('base64url') !== secret) return null;
  return { kind: kind === 'p' ? 'public' : 'private', id, secret };
}

/** Nuova chiave pubblica: id casuale (non segreto, identifica la chiave) e segreto da 256 bit. */
export function generatePublicKey(): { id: string; secret: string; token: string } {
  const id = base32(randomBytes(ID_BYTES));
  const secret = randomBytes(SECRET_BYTES).toString('base64url');
  return { id, secret, token: formatPublicKey(id, secret) };
}

export function formatPublicKey(id: string, secret: string): string {
  return `vpa1p.${id}.${secret}`;
}
