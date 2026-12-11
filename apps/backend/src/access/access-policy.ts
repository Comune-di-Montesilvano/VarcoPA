import type { ParsedKey } from './public-key.format.js';
import type { PublicKeyRecord } from './public-keys.service.js';

/** Tipi di osservazione (CHECK di access_observations.kind). */
export type ObservationKind =
  | 'no_key'
  | 'unknown_key'
  | 'origin_not_allowed'
  | 'bad_path'
  | 'method_not_allowed'
  | 'not_found'
  | 'rate_limited'
  | 'login_failed'
  | 'legacy'
  | 'forbidden_role'
  | 'bad_request';

export type AccessMode = 'observe' | 'enforce';

export type AccessDecision =
  | { allow: true; corsOrigin: string | null; observe?: ObservationKind; keyId: string | null }
  | { allow: false; status: 401 | 403; corsOrigin: string | null; observe: ObservationKind; keyId: string | null };

export interface AccessInput {
  mode: AccessMode;
  /** Chiave parsata; null se l'header manca o non e' parsabile. */
  key: ParsedKey | null;
  /** Record della chiave (anche revocata) se l'id e' noto. */
  record: PublicKeyRecord | null;
  /** Segreto verificato a tempo costante contro quello della chiave. */
  secretOk: boolean;
  origin: string | undefined;
  /** Header X-Api-Key presente: distingue "nessuna chiave" da "chiave malformata". */
  keyPresent?: boolean;
  /** Unione delle origini ammesse di tutte le chiavi attive (per l'header CORS). */
  allOrigins?: ReadonlySet<string>;
}

/** Origine ammessa dal preflight: presente, mai "null", nell'unione (confronto esatto). */
export function preflightAllowed(origin: string | undefined, allOrigins: ReadonlySet<string>): boolean {
  return origin !== undefined && origin !== 'null' && allOrigins.has(origin);
}

/**
 * Regole di accesso al pubblico (spec §5.4.2). In observe ogni caso negativo
 * e' servito ma osservato; in enforce: chiave mancante/ignota/revocata/di tipo
 * sbagliato → 401, origine non ammessa per la chiave → 403. L'origine finisce
 * in corsOrigin solo se e' nell'unione delle origini ammesse.
 */
export function decidePublicAccess(input: AccessInput): AccessDecision {
  const { mode, key, record, secretOk, origin } = input;
  const union = input.allOrigins ?? new Set(record?.status === 'active' ? record.origins : []);
  const corsOrigin = preflightAllowed(origin, union) ? (origin as string) : null;

  let kind: ObservationKind | undefined;
  let keyId: string | null = null;
  if (key === null) {
    kind = input.keyPresent ? 'unknown_key' : 'no_key';
  } else if (key.kind !== 'public' || record === null || record.id !== key.id) {
    kind = 'unknown_key';
  } else {
    // Id noto: registrato anche se revocato o con segreto errato (utile all'admin).
    keyId = record.id;
    if (record.status !== 'active' || !secretOk) kind = 'unknown_key';
    else if (origin === undefined ? !record.allowServer : origin === 'null' || !record.origins.includes(origin)) {
      kind = 'origin_not_allowed';
    }
  }

  if (kind === undefined) return { allow: true, corsOrigin, keyId };
  if (mode === 'observe') return { allow: true, corsOrigin, observe: kind, keyId };
  return { allow: false, status: kind === 'origin_not_allowed' ? 403 : 401, corsOrigin, observe: kind, keyId };
}
