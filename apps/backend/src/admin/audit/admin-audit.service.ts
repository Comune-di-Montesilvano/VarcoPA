/** Esecutore SQL minimo: DataSource o EntityManager di una transazione. */
export interface AuditDb {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

export interface AdminAuditEntry {
  actor: string;
  action: string;
  target: string;
  before?: unknown;
  after?: unknown;
}

/** Nomi di campo che possono contenere segreti (confronto senza maiuscole, anche come parte del nome). */
const SECRET_FIELD = /secret|token|password|passwd|credential|authorization|api[-_]?key|private[-_]?key|cookie|session[-_]?key/i;
const MAX_DEPTH = 20;

/**
 * Copia del valore senza i campi segreti (spec §5.4.6: valore prima/dopo
 * senza segreti), ricorsiva su oggetti e array. Riferimenti circolari e
 * annidamenti eccessivi diventano un segnaposto, mai un errore.
 */
export function redactSecrets(value: unknown): unknown {
  const seen = new WeakSet<object>();
  const walk = (v: unknown, depth: number): unknown => {
    if (v === null || typeof v !== 'object') return v;
    if (v instanceof Date) return v;
    if (seen.has(v)) return '[circolare]';
    if (depth >= MAX_DEPTH) return '[troncato]';
    seen.add(v);
    try {
      if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        if (!SECRET_FIELD.test(k)) out[k] = walk(x, depth + 1);
      }
      return out;
    } finally {
      seen.delete(v);
    }
  };
  return walk(value, 0);
}

const json = (v: unknown): string | null => (v === undefined || v === null ? null : JSON.stringify(redactSecrets(v)));

/**
 * Unico punto di scrittura di admin_audit (chi, cosa, quando, prima/dopo).
 * Con `db` (EntityManager di una transazione) la riga e' scritta nella stessa
 * transazione della modifica che registra.
 */
export class AdminAuditService {
  constructor(private readonly db: AuditDb) {}

  async log(e: AdminAuditEntry, db: AuditDb = this.db): Promise<void> {
    await db.query('insert into admin_audit (actor, action, target, before, after) values ($1, $2, $3, $4, $5)', [
      e.actor,
      e.action,
      e.target,
      json(e.before),
      json(e.after),
    ]);
  }
}
