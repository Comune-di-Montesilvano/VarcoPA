import { Logger } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import { AdminAuditService } from '../admin/audit/admin-audit.service.js';
import type { SecretBox, SecretContext } from '../crypto/secret-box.js';
import { formatPublicKey, generatePublicKey } from './public-key.format.js';

export interface PublicKeyRecord {
  id: string;
  name: string;
  origins: string[];
  allowServer: boolean;
  status: 'active' | 'revoked';
}

/** Canale Redis su cui si notifica ogni modifica a chiavi o modalita' di accesso. */
export const ACCESS_CHANGED_CHANNEL = 'access:changed';

export interface AccessPublisher {
  publish(channel: string, message: string): Promise<unknown>;
}

/** Input non valido (Task 14 lo traduce in 400). */
export class PublicKeyInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicKeyInputError';
  }
}

export class PublicKeyNotFoundError extends Error {
  constructor() {
    super('chiave pubblica non trovata');
    this.name = 'PublicKeyNotFoundError';
  }
}

/** Operazione non ammessa su una chiave revocata (Task 14 la traduce in 409). */
export class PublicKeyRevokedError extends Error {
  constructor() {
    super('chiave pubblica revocata');
    this.name = 'PublicKeyRevokedError';
  }
}

const MAX_NAME = 100;
const MAX_ORIGINS = 50;
const MAX_ORIGIN_LENGTH = 255;
const LAST_USED_INTERVAL_MS = 60_000;
const COLUMNS = 'id, name, origins, allow_server, status';

const secretContext = (id: string): SecretContext => ({ table: 'public_keys', recordId: id, field: 'secret_enc' });

/** Testo dell'utente nei messaggi d'errore: breve e serializzato. */
const quote = (raw: string) => JSON.stringify(raw.slice(0, 80));

/**
 * Origine canonica "scheme://host[:porta]" (http/https), come la serializza il
 * browser nell'header Origin. Tollera cio' che si incolla dalla barra degli
 * indirizzi: spazi attorno, un solo "/" finale, host in maiuscolo. Rifiuta
 * path, query, frammento e credenziali.
 */
export function normalizeOrigin(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_ORIGIN_LENGTH) {
    throw new PublicKeyInputError('origine non valida');
  }
  const trimmed = raw.trim();
  const candidate = trimmed.endsWith('/') && !trimmed.endsWith('//') ? trimmed.slice(0, -1) : trimmed;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new PublicKeyInputError(`origine non valida: ${quote(raw)}`);
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin.toLowerCase() !== candidate.toLowerCase()) {
    throw new PublicKeyInputError(`origine non valida: ${quote(raw)} (atteso scheme://host[:porta])`);
  }
  return url.origin;
}

function validName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (name === '' || name.length > MAX_NAME) throw new PublicKeyInputError(`nome obbligatorio (max ${MAX_NAME} caratteri)`);
  return name;
}

function validOrigins(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_ORIGINS) throw new PublicKeyInputError(`origini: lista di max ${MAX_ORIGINS}`);
  return [...new Set(raw.map(normalizeOrigin))];
}

function validAllowServer(raw: unknown): boolean {
  if (typeof raw !== 'boolean') throw new PublicKeyInputError('allowServer deve essere booleano');
  return raw;
}

interface Row {
  id: string;
  name: string;
  origins: string[];
  allow_server: boolean;
  status: 'active' | 'revoked';
}

const toRecord = (r: Row): PublicKeyRecord => ({
  id: r.id,
  name: r.name,
  origins: [...r.origins],
  allowServer: r.allow_server,
  status: r.status,
});

const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Chiavi pubbliche (spec §5.4.2): segreto cifrato con SecretBox (rileggibile
 * dall'admin), mai in log o audit. Ogni mutazione scrive admin_audit nella
 * stessa transazione e pubblica access:changed dopo il commit.
 */
export class PublicKeysService {
  private readonly logger = new Logger('PublicKeysService');
  private readonly lastUsedWrite = new Map<string, number>();
  private readonly auditLog: AdminAuditService;

  constructor(
    private readonly ds: DataSource,
    private readonly secretBox: SecretBox,
    private readonly publisher: AccessPublisher | null,
    private readonly now: () => number = Date.now,
  ) {
    this.auditLog = new AdminAuditService(ds);
  }

  async create(
    input: { name: string; origins: string[]; allowServer: boolean },
    actor: string,
  ): Promise<{ record: PublicKeyRecord; token: string }> {
    const name = validName(input.name);
    const origins = validOrigins(input.origins);
    const allowServer = validAllowServer(input.allowServer);
    const { id, secret, token } = generatePublicKey();
    const secretEnc = this.secretBox.encrypt(secret, secretContext(id));
    const record = await this.ds.transaction(async (m) => {
      const rows = (await m.query(
        `insert into public_keys (id, name, secret_enc, origins, allow_server, created_by)
         values ($1, $2, $3, $4, $5, $6) returning ${COLUMNS}`,
        [id, name, secretEnc, origins, allowServer, actor],
      )) as Row[];
      const rec = toRecord(rows[0] as Row);
      await this.audit(m, actor, 'public_key.create', id, null, rec);
      return rec;
    });
    await this.notify();
    return { record, token };
  }

  /**
   * Token completo, ricomposto decifrando secret_enc (da ricopiare nella
   * configurazione dei form). Ogni lettura e' registrata in admin_audit (chi,
   * quale chiave), mai il token.
   */
  async reveal(id: string, actor: string): Promise<string> {
    return this.ds.transaction(async (m) => {
      const rows = (await m.query('select secret_enc, status from public_keys where id = $1', [id])) as {
        secret_enc: string;
        status: string;
      }[];
      const row = rows[0];
      if (!row) throw new PublicKeyNotFoundError();
      if (row.status !== 'active') throw new PublicKeyRevokedError();
      const token = formatPublicKey(id, this.secretBox.decrypt(row.secret_enc, secretContext(id)));
      await this.audit(m, actor, 'public_key.reveal', id, null, null);
      return token;
    });
  }

  async update(
    id: string,
    patch: Partial<Pick<PublicKeyRecord, 'name' | 'origins' | 'allowServer'>>,
    actor: string,
  ): Promise<PublicKeyRecord> {
    const name = patch.name === undefined ? null : validName(patch.name);
    const origins = patch.origins === undefined ? null : validOrigins(patch.origins);
    const allowServer = patch.allowServer === undefined ? null : validAllowServer(patch.allowServer);
    const record = await this.ds.transaction(async (m) => {
      const before = await this.lockedRecord(m, id);
      await m.query(
        `update public_keys set name = coalesce($2, name), origins = coalesce($3::text[], origins),
           allow_server = coalesce($4, allow_server) where id = $1`,
        [id, name, origins, allowServer],
      );
      const after = await this.lockedRecord(m, id);
      await this.audit(m, actor, 'public_key.update', id, before, after);
      return after;
    });
    await this.notify();
    return record;
  }

  /**
   * Aggiunge un'origine a una chiave attiva (azione "censisci" dei client
   * legacy): lock della riga, aggiunta solo se manca, audit della modifica
   * (`public_key.update`, se cambia) e dell'azione (`reason`) nella stessa
   * transazione; `access:changed` dopo il commit, solo se cambia. Enroll
   * concorrenti sulla stessa chiave non perdono origini.
   */
  async addOrigin(id: string, origin: string, actor: string, reason = 'legacy.enroll'): Promise<PublicKeyRecord> {
    const canonical = normalizeOrigin(origin);
    const { record, changed } = await this.ds.transaction(async (m) => {
      const before = await this.lockedRecord(m, id);
      if (before.status !== 'active') throw new PublicKeyRevokedError();
      let after = before;
      if (!before.origins.includes(canonical)) {
        if (before.origins.length >= MAX_ORIGINS) throw new PublicKeyInputError(`origini: lista di max ${MAX_ORIGINS}`);
        await m.query('update public_keys set origins = array_append(origins, $2) where id = $1', [id, canonical]);
        after = await this.lockedRecord(m, id);
        await this.audit(m, actor, 'public_key.update', id, before, after);
      }
      await this.auditLog.log({ actor, action: reason, target: id, after: { origin: canonical } }, m);
      return { record: after, changed: after !== before };
    });
    if (changed) await this.notify();
    return record;
  }

  /** Idempotente: revocare una chiave gia' revocata non cambia nulla. */
  async revoke(id: string, actor: string): Promise<void> {
    const changed = await this.ds.transaction(async (m) => {
      const before = await this.lockedRecord(m, id);
      if (before.status === 'revoked') return false;
      await m.query(`update public_keys set status = 'revoked', revoked_at = now() where id = $1`, [id]);
      await this.audit(m, actor, 'public_key.revoke', id, before, { ...before, status: 'revoked' });
      return true;
    });
    if (changed) await this.notify();
  }

  async list(): Promise<PublicKeyRecord[]> {
    const rows = (await this.ds.query(`select ${COLUMNS} from public_keys order by created_at, id`)) as Row[];
    return rows.map(toRecord);
  }

  /**
   * Aggiorna last_used_at senza bloccare la richiesta, al massimo una volta al
   * minuto per chiave (per processo). Errori solo registrati.
   */
  markUsed(id: string): void {
    const t = this.now();
    const last = this.lastUsedWrite.get(id);
    if (last !== undefined && t - last < LAST_USED_INTERVAL_MS) return;
    this.lastUsedWrite.set(id, t);
    this.ds
      .query('update public_keys set last_used_at = now() where id = $1', [id])
      .catch((err: unknown) => this.logger.warn(`last_used_at non aggiornato (chiave ${id}): ${describe(err)}`));
  }

  private async lockedRecord(m: EntityManager, id: string): Promise<PublicKeyRecord> {
    const rows = (await m.query(`select ${COLUMNS} from public_keys where id = $1 for update`, [id])) as Row[];
    if (!rows[0]) throw new PublicKeyNotFoundError();
    return toRecord(rows[0]);
  }

  /** Audit senza segreti: solo nome, origini, uso server, stato. */
  private async audit(
    m: EntityManager,
    actor: string,
    action: string,
    id: string,
    before: PublicKeyRecord | null,
    after: PublicKeyRecord | null,
  ): Promise<void> {
    await this.auditLog.log({ actor, action, target: id, before, after }, m);
  }

  /** Pubblicazione best-effort: senza Redis le cache si aggiornano comunque entro 30 s. */
  private async notify(): Promise<void> {
    if (!this.publisher) return;
    try {
      await this.publisher.publish(ACCESS_CHANGED_CHANNEL, 'public_keys');
    } catch (err) {
      this.logger.warn(`${ACCESS_CHANGED_CHANNEL} non pubblicato: ${describe(err)}`);
    }
  }
}
