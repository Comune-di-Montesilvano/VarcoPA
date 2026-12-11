import { useCallback, useEffect, useState } from 'react';
import { setSession, type AdminUser, type Role } from './session';

export const API_BASE = '/api/admin';
/** Dataset gestiti in fase 1 (il backend risponde 404 agli altri). */
export const DATASETS = ['scuole'] as const;
export const DATASET_LABELS: Record<string, string> = { scuole: 'Scuole' };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const STATUS_MESSAGES: Record<number, string> = {
  400: 'Richiesta non valida: controllare i dati inseriti.',
  401: 'Sessione scaduta: accedere di nuovo.',
  403: 'Permessi insufficienti per questa operazione.',
  404: 'Risorsa non trovata.',
  409: "Operazione in conflitto con lo stato attuale: ricaricare la pagina e riprovare.",
  429: 'Troppe richieste: riprovare tra qualche minuto.',
};

function statusMessage(status: number): string {
  return STATUS_MESSAGES[status] ?? (status >= 500 ? 'Il server non ha completato la richiesta: riprovare più tardi.' : `Richiesta non riuscita (${status}).`);
}

/** Messaggio `errore` del server, se c'e'. Il corpo non viene mai stampato o registrato. */
async function errorMessage(res: Response): Promise<string> {
  try {
    const body: unknown = await res.json();
    if (typeof body === 'object' && body !== null) {
      const errore = (body as Record<string, unknown>).errore;
      if (typeof errore === 'string' && errore.trim() !== '') return errore;
    }
  } catch {
    // corpo assente o non JSON: messaggio generico
  }
  return statusMessage(res.status);
}

export interface ApiOptions {
  /** false solo per il login: un 401 li' significa credenziali errate, non sessione scaduta. */
  sessionExpiry?: boolean;
}

/**
 * Chiamata alle API admin: JSON, cookie di sessione (same-origin), nessun
 * token lato JavaScript. Un 401 chiude la sessione (torna il login); gli
 * errori portano il messaggio `errore` del server.
 */
export async function api<T = void>(method: string, path: string, body?: unknown, opts: ApiOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(0, 'Server non raggiungibile: controllare la connessione e riprovare.');
  }
  if (!res.ok) {
    const message = await errorMessage(res);
    if (res.status === 401 && opts.sessionExpiry !== false) setSession(null);
    throw new ApiError(res.status, message);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text === '' ? undefined : JSON.parse(text)) as T;
}

export function messageOf(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Errore imprevisto: ricaricare la pagina.';
}

export interface Loaded<T> {
  data: T | undefined;
  error: string | undefined;
  loading: boolean;
  reload: () => void;
}

/** GET con stato di caricamento; `reload` rilegge mantenendo i dati gia' mostrati. */
export function useLoad<T>(path: string): Loaded<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    api<T>('GET', path).then(
      (d) => {
        if (!alive) return;
        setData(d);
        setError(undefined);
        setLoading(false);
      },
      (err: unknown) => {
        if (!alive) return;
        setError(messageOf(err));
        setLoading(false);
      },
    );
    return () => {
      alive = false;
    };
  }, [path, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload };
}

// ── Tipi delle API admin (Task 14) ───────────────────────────────────────────

export type { AdminUser, Role };
export type AccessMode = 'observe' | 'enforce';
export type DatasetAlert = 'import_failed' | 'import_rejected' | 'stale' | 'pending_confirmation' | 'no_active_version';

export interface DatasetStatus {
  dataset: string;
  activeVersionId: string | null;
  rows: number | null;
  activatedAt: string | null;
  lastRun: { status: string; finishedAt: string | null; error: string | null } | null;
  alerts: DatasetAlert[];
}

export interface DashboardView {
  datasets: DatasetStatus[];
  legacyCallers7d: number;
  unknownAccess7d: number;
  adminRejected7d: number;
  accessMode: AccessMode;
}

export interface SourceView {
  dataset: string;
  url: string;
  cron: string;
  enabled: boolean;
  minRatio: number;
}

export type ImportStatus = 'running' | 'succeeded' | 'pending_confirmation' | 'unchanged' | 'rejected' | 'failed';

export interface ImportRunView {
  id: string;
  trigger: 'cron' | 'manual';
  status: ImportStatus;
  startedAt: string;
  finishedAt: string | null;
  rows: number | null;
  error: string | null;
  versionId: string | null;
  versionStatus: string | null;
}

export interface PublicKeyRecord {
  id: string;
  name: string;
  origins: string[];
  allowServer: boolean;
  status: 'active' | 'revoked';
}

export interface AccessModeView {
  mode: AccessMode;
  activeKeys: number;
}

export type Surface = 'public' | 'private' | 'admin';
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

export interface ObservationAggregate {
  surface: Surface;
  kind: ObservationKind;
  status: number;
  keyId: string | null;
  origin: string;
  referer: string;
  path: string;
  ipTrunc: string;
  /** Solo nella vista legacy (e con filtro kind=legacy). */
  userAgent?: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
}

export interface ObservationsPage {
  items: ObservationAggregate[];
  truncated: boolean;
}

export interface AuditEntryView {
  id: string;
  at: string;
  actor: string;
  action: string;
  target: string | null;
  before: unknown;
  after: unknown;
}

export interface AuditPage {
  items: AuditEntryView[];
  nextBefore: string | null;
}
