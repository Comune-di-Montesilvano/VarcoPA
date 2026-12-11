import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { KID_PATTERN } from './key-id.js';

/** Dove vive il segreto: legato al ciphertext tramite AAD (spec §5.4.1). */
export interface SecretContext {
  table: string;
  recordId: string;
  field: string;
}

/**
 * Decifratura fallita per qualsiasi motivo (formato, kid, tag, contesto).
 * Il messaggio e' volutamente generico: mai plaintext, chiavi o ciphertext.
 */
export class DecryptError extends Error {
  constructor(message = 'decryption failed') {
    super(message);
    this.name = 'DecryptError';
  }
}

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const MASTER_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HKDF_SALT = 'varcopa';
const HKDF_INFO = 'secret-box:v1';
const B64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

/** Base64url senza padding, rifiutando caratteri estranei e codifiche non canoniche. */
function decodeB64url(segment: string): Buffer {
  if (!B64URL_PATTERN.test(segment)) throw new DecryptError('malformed encrypted value');
  const buf = Buffer.from(segment, 'base64url');
  if (buf.toString('base64url') !== segment) throw new DecryptError('malformed encrypted value');
  return buf;
}

/** Escape di '%' e '|' perche' l'AAD `v1|kid|table|recordId|field` resti non ambigua. */
function escapeAadPart(part: string): string {
  return part.replace(/%/g, '%25').replace(/\|/g, '%7C');
}

function buildAad(kid: string, ctx: SecretContext): Buffer {
  const parts = [VERSION, kid, ctx.table, ctx.recordId, ctx.field].map(escapeAadPart);
  return Buffer.from(parts.join('|'), 'utf8');
}

interface ParsedValue {
  kid: string;
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

function parse(value: string): ParsedValue {
  if (typeof value !== 'string') throw new DecryptError('malformed encrypted value');
  const segments = value.split(':');
  if (segments.length !== 4) throw new DecryptError('malformed encrypted value');
  const [version, kid, nonceB64, ctB64] = segments as [string, string, string, string];
  if (version !== VERSION) throw new DecryptError('unsupported encrypted value version');
  if (!KID_PATTERN.test(kid)) throw new DecryptError('malformed encrypted value');
  const nonce = decodeB64url(nonceB64);
  if (nonce.length !== NONCE_BYTES) throw new DecryptError('malformed encrypted value');
  const sealed = decodeB64url(ctB64);
  if (sealed.length < TAG_BYTES) throw new DecryptError('malformed encrypted value');
  return {
    kid,
    nonce,
    ciphertext: sealed.subarray(0, sealed.length - TAG_BYTES),
    tag: sealed.subarray(sealed.length - TAG_BYTES),
  };
}

/**
 * Cifratura dei segreti a riposo (spec §5.4.1): AES-256-GCM con chiave per
 * scopo derivata via HKDF-SHA-384 da ogni chiave master del keyring.
 * Formato: `v1:<kid>:<nonce b64url>:<ciphertext+tag b64url>`.
 */
export class SecretBox {
  readonly #keys = new Map<string, Buffer>();
  readonly #activeKid: string;

  constructor(keys: Map<string, Buffer>, activeKid: string) {
    for (const [kid, master] of keys) {
      if (!KID_PATTERN.test(kid)) throw new Error(`SecretBox: invalid key id "${kid}"`);
      if (master.length !== MASTER_KEY_BYTES) {
        throw new Error(`SecretBox: key "${kid}" must be ${MASTER_KEY_BYTES} bytes`);
      }
      const derived = hkdfSync('sha384', master, HKDF_SALT, HKDF_INFO, MASTER_KEY_BYTES);
      this.#keys.set(kid, Buffer.from(derived));
    }
    if (!this.#keys.has(activeKid)) throw new Error(`SecretBox: active key id "${activeKid}" not in keyring`);
    this.#activeKid = activeKid;
  }

  encrypt(plaintext: string, ctx: SecretContext): string {
    const kid = this.#activeKid;
    const key = this.#keys.get(kid) as Buffer;
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(buildAad(kid, ctx));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const sealed = Buffer.concat([ciphertext, cipher.getAuthTag()]);
    return `${VERSION}:${kid}:${nonce.toString('base64url')}:${sealed.toString('base64url')}`;
  }

  /** Lancia DecryptError su qualsiasi problema: mai fallback, mai valore parziale. */
  decrypt(value: string, ctx: SecretContext): string {
    const { kid, nonce, ciphertext, tag } = parse(value);
    const key = this.#keys.get(kid);
    if (!key) throw new DecryptError('unknown key id');
    try {
      const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
      decipher.setAAD(buildAad(kid, ctx));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      // L'errore di node:crypto non viene propagato come cause: solo messaggio generico.
      throw new DecryptError();
    }
  }

  /** true se il kid del valore differisce da quello attivo; lancia DecryptError se il valore e' malformato. */
  needsRotation(value: string): boolean {
    return parse(value).kid !== this.#activeKid;
  }
}
