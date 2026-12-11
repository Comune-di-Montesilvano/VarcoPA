import { randomBytes } from 'node:crypto';
import { hmacSha384 } from '../../crypto/hmac.js';
import { isAdminRole, type AdminPrincipal } from './admin-principal.js';

export interface SessionsDb {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

/** Scadenza assoluta: 8 ore dalla creazione. */
export const SESSION_ABSOLUTE_MS = 8 * 60 * 60 * 1000;
/** Scadenza per inattivita': 30 minuti dall'ultimo accesso. */
export const SESSION_IDLE_MS = 30 * 60 * 1000;
/** L'ultimo accesso si aggiorna al piu' una volta al minuto. */
const TOUCH_INTERVAL_MS = 60 * 1000;
/** Righe scadute o revocate tenute un giorno, poi cancellate alla creazione di nuove sessioni. */
const RETENTION_MS = 24 * 60 * 60 * 1000;
const TOKEN_BYTES = 32;
/** 32 byte in base64url senza padding. */
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

interface Row {
  username: string;
  role: string;
  last_seen_at: Date;
}

/**
 * Sessioni admin lato server. Il cookie porta solo il token casuale; nel DB
 * c'e' solo hmacSha384(sessionKey, token): una copia del DB non permette di
 * impersonare nessuno.
 */
export class AdminSessionsService {
  constructor(
    private readonly db: SessionsDb,
    private readonly sessionKey: Buffer,
    private readonly now: () => number = Date.now,
  ) {}

  async create(p: AdminPrincipal): Promise<string> {
    if (!isAdminRole(p.role) || typeof p.username !== 'string' || p.username === '') {
      throw new Error('AdminSessionsService.create: principal non valido');
    }
    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    const t = this.now();
    await this.db.query('delete from admin_sessions where expires_at < $1 or revoked_at < $1', [new Date(t - RETENTION_MS)]);
    await this.db.query(
      `insert into admin_sessions (id_hash, username, role, created_at, expires_at, last_seen_at)
       values ($1, $2, $3, $4, $5, $4)`,
      [this.hash(token), p.username, p.role, new Date(t), new Date(t + SESSION_ABSOLUTE_MS)],
    );
    return token;
  }

  async resolve(token: string): Promise<AdminPrincipal | null> {
    if (!isToken(token)) return null;
    const t = this.now();
    const id = this.hash(token);
    const rows = (await this.db.query(
      `select username, role, last_seen_at from admin_sessions
        where id_hash = $1 and revoked_at is null and expires_at > $2 and last_seen_at > $3`,
      [id, new Date(t), new Date(t - SESSION_IDLE_MS)],
    )) as Row[];
    const row = rows[0];
    if (!row || !isAdminRole(row.role)) return null;
    if (t - row.last_seen_at.getTime() >= TOUCH_INTERVAL_MS) {
      await this.db.query('update admin_sessions set last_seen_at = $2 where id_hash = $1 and revoked_at is null', [id, new Date(t)]);
    }
    return { username: row.username, role: row.role };
  }

  async revoke(token: string): Promise<void> {
    if (!isToken(token)) return;
    await this.db.query('update admin_sessions set revoked_at = $2 where id_hash = $1 and revoked_at is null', [
      this.hash(token),
      new Date(this.now()),
    ]);
  }

  private hash(token: string): Buffer {
    return hmacSha384(this.sessionKey, token);
  }
}

function isToken(v: unknown): v is string {
  return typeof v === 'string' && TOKEN_FORMAT.test(v);
}
