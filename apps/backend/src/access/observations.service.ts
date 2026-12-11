import { Logger } from '@nestjs/common';
import type { Request } from 'express';
import type { Role } from '../config/bootstrap-config.js';
import { truncateIp } from '../http/client-ip.js';
import type { ObservationKind } from './access-policy.js';

export interface ObservationInput {
  surface: Role;
  kind: ObservationKind;
  status: number;
  keyId: string | null;
  origin: string;
  referer: string;
  path: string;
  ip: string;
  userAgent: string;
}

/** Riga normalizzata: valori ASCII stampabili, troncati ai limiti delle colonne. */
export interface ObservationRow {
  surface: Role;
  kind: ObservationKind;
  status: number;
  keyId: string | null;
  origin: string;
  referer: string;
  path: string;
  ipTrunc: string;
  userAgent: string;
  day: string;
}

export interface ObservationsDb {
  query(sql: string, params?: unknown[]): Promise<unknown>;
  transaction<T>(run: (m: { query(sql: string, params?: unknown[]): Promise<unknown> }) => Promise<T>): Promise<T>;
}

/** Limiti delle colonne (CHECK in access_observations). */
export const LIMITS = { origin: 255, referer: 512, path: 200, ipTrunc: 64, userAgent: 200, keyId: 64 } as const;
/**
 * Gruppi di tipi con tetti giornalieri separati: un flusso di scansioni
 * (not_found, bad_path, ...) da migliaia di path non deve consumare il budget
 * delle osservazioni su cui si decide il cutover (legacy, chiavi e origini).
 */
export type ObservationGroup = 'legacy' | 'access' | 'admin' | 'scan';

const KIND_GROUP: Readonly<Record<ObservationKind, ObservationGroup>> = {
  legacy: 'legacy',
  no_key: 'access',
  unknown_key: 'access',
  origin_not_allowed: 'access',
  rate_limited: 'access',
  login_failed: 'admin',
  forbidden_role: 'admin',
  bad_request: 'admin',
  not_found: 'scan',
  bad_path: 'scan',
  method_not_allowed: 'scan',
};

/** Tipo sconosciuto (non previsto dal tipo TS) → scan, il gruppo meno prezioso. */
export const groupOf = (kind: ObservationKind): ObservationGroup => KIND_GROUP[kind] ?? 'scan';

/**
 * Righe nuove per giorno e per gruppo; oltre, le nuove combinazioni del gruppo
 * confluiscono nelle righe "(altro)" (una per superficie/tipo/status).
 */
export const DAILY_ROW_CAPS: Readonly<Record<ObservationGroup, number>> = { legacy: 1000, access: 2000, admin: 500, scan: 1500 };
/** Tetto complessivo (somma dei gruppi). */
export const DAILY_ROW_CAP = Object.values(DAILY_ROW_CAPS).reduce((a, b) => a + b, 0);
export const OTHER = '(altro)';
const FLUSH_INTERVAL_MS = 10_000;
const SURFACES: readonly Role[] = ['public', 'private', 'admin'];

/**
 * Prima ASCII (ogni carattere fuori da 0x20-0x7E → "?"), poi troncamento:
 * cosi' la lunghezza in caratteri e' anche quella in byte e la riga resta
 * entro il limite dell'indice btree di dedup (Task 4).
 */
export function sanitize(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[^\x20-\x7e]/g, '?').slice(0, max);
}

/** Toglie query string e frammento: possono contenere chiavi o dati personali. */
export function withoutQuery(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

function safeTruncateIp(ip: string): string {
  try {
    return truncateIp(ip);
  } catch {
    return '';
  }
}

/** Fuso dell'ente: il "giorno" del tetto giornaliero e della dashboard. */
export const OBSERVATION_TIMEZONE = 'Europe/Rome';
// en-CA formatta come YYYY-MM-DD.
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: OBSERVATION_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
/** Giorno (YYYY-MM-DD, Europe/Rome) dell'istante dato. */
export const dayOf = (t: number) => dayFormat.format(new Date(t));

export function normalizeObservation(o: ObservationInput, now: number): ObservationRow {
  const keyId = o.keyId === null ? null : sanitize(o.keyId, LIMITS.keyId);
  return {
    surface: SURFACES.includes(o.surface) ? o.surface : 'public',
    kind: o.kind,
    status: Number.isInteger(o.status) ? o.status : 0,
    keyId: keyId === '' ? null : keyId,
    origin: sanitize(o.origin, LIMITS.origin),
    referer: sanitize(withoutQuery(typeof o.referer === 'string' ? o.referer : ''), LIMITS.referer),
    path: sanitize(withoutQuery(typeof o.path === 'string' ? o.path : ''), LIMITS.path),
    // Mai l'IP completo: solo /24 o /48 (spec §5.4.3); IP non valido → ''.
    ipTrunc: sanitize(safeTruncateIp(typeof o.ip === 'string' ? o.ip : ''), LIMITS.ipTrunc),
    userAgent: sanitize(o.userAgent, LIMITS.userAgent),
    day: dayOf(now),
  };
}

/** Riga "(altro)" in cui confluiscono le combinazioni oltre il tetto. */
function otherRow(r: ObservationRow): ObservationRow {
  return { ...r, keyId: null, origin: OTHER, referer: '', path: OTHER, ipTrunc: '', userAgent: '' };
}

interface Entry {
  row: ObservationRow;
  count: number;
  firstSeen: number;
  lastSeen: number;
  /** Flush falliti che hanno incluso questa voce. */
  attempts: number;
}

/** Oltre questo numero di flush falliti le voci vengono scartate: mai bloccare le scritture successive. */
export const MAX_FLUSH_ATTEMPTS = 3;

const entryKey = (r: ObservationRow) =>
  JSON.stringify([r.surface, r.kind, r.status, r.keyId ?? '', r.origin, r.referer, r.path, r.ipTrunc, r.userAgent, r.day]);

function header(req: Request, name: string): string {
  const v = req.headers[name];
  return typeof v === 'string' ? v : '';
}

/**
 * Registrazione aggregata delle chiamate rifiutate o non autorizzate (spec
 * §5.4.2-bis): buffer in memoria, flush ogni 10 s con upsert count+n. Al piu'
 * DAILY_ROW_CAPS[gruppo] righe nuove al giorno per gruppo di tipi; il buffer
 * stesso e' limitato agli stessi tetti. record() non lancia e non attende mai.
 */
export class ObservationsService {
  private readonly logger = new Logger('ObservationsService');
  private buffer = new Map<string, Entry>();
  /** Voci nel buffer per gruppo (tetto del buffer per gruppo, come per il DB). */
  private bufferGroups = new Map<ObservationGroup, number>();
  private flushing: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly db: ObservationsDb,
    private readonly now: () => number = Date.now,
  ) {}

  record(o: ObservationInput): void {
    try {
      const t = this.now();
      this.add({ row: normalizeObservation(o, t), count: 1, firstSeen: t, lastSeen: t, attempts: 0 });
    } catch (err) {
      this.logger.error(`osservazione scartata: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Rifiuto di una richiesta: legge da req solo header e path (mai query, mai X-Api-Key). */
  recordRejection(req: Request, status: number, kind: ObservationKind, surface: Role, keyId: string | null = null): void {
    this.record({
      surface,
      kind,
      status,
      keyId,
      origin: header(req, 'origin'),
      referer: header(req, 'referer'),
      path: typeof req.originalUrl === 'string' ? req.originalUrl : '',
      ip: req.clientIp ?? '',
      userAgent: header(req, 'user-agent'),
    });
  }

  private add(entry: Entry): void {
    let row = entry.row;
    let key = entryKey(row);
    const group = groupOf(row.kind);
    if (!this.buffer.has(key) && (this.bufferGroups.get(group) ?? 0) >= DAILY_ROW_CAPS[group]) {
      row = otherRow(row);
      key = entryKey(row);
    }
    const e = this.buffer.get(key);
    if (e) {
      e.count += entry.count;
      e.firstSeen = Math.min(e.firstSeen, entry.firstSeen);
      e.lastSeen = Math.max(e.lastSeen, entry.lastSeen);
      e.attempts = Math.max(e.attempts, entry.attempts);
    } else {
      this.buffer.set(key, { ...entry, row });
      this.bufferGroups.set(group, (this.bufferGroups.get(group) ?? 0) + 1);
    }
  }

  start(): void {
    this.timer = setInterval(() => void this.flush(), FLUSH_INTERVAL_MS);
    this.timer.unref();
  }

  /** Ferma il timer e scrive quanto resta. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.flush();
  }

  /**
   * Flush serializzati, una transazione per giorno. Se un giorno fallisce,
   * tornano nel buffer solo le sue voci (gli altri giorni sono gia' scritti:
   * rimetterli conterebbe due volte); dopo MAX_FLUSH_ATTEMPTS sono scartate.
   */
  flush(): Promise<void> {
    this.flushing = this.flushing.then(async () => {
      if (this.buffer.size === 0) return;
      const entries = [...this.buffer.values()];
      this.buffer = new Map();
      this.bufferGroups = new Map();
      const byDay = new Map<string, Entry[]>();
      for (const e of entries) byDay.set(e.row.day, [...(byDay.get(e.row.day) ?? []), e]);
      for (const [day, dayEntries] of byDay) {
        try {
          await this.write(day, dayEntries);
        } catch (err) {
          this.requeue(day, dayEntries, err);
        }
      }
    });
    return this.flushing;
  }

  private requeue(day: string, entries: Entry[], err: unknown): void {
    const failed = entries.map((e) => ({ ...e, attempts: e.attempts + 1 }));
    const dropped = failed.filter((e) => e.attempts >= MAX_FLUSH_ATTEMPTS);
    const message = err instanceof Error ? err.message : String(err);
    if (dropped.length > 0) {
      // Solo conteggi, superfici e tipi: mai i valori registrati.
      const what = [...new Set(dropped.map((e) => `${e.row.surface}/${e.row.kind}`))].join(', ');
      this.logger.error(`osservazioni del ${day} scartate dopo ${MAX_FLUSH_ATTEMPTS} tentativi: ${dropped.length} voci (${what}): ${message}`);
    } else {
      this.logger.error(`flush osservazioni del ${day} fallito, ritento: ${message}`);
    }
    for (const e of failed) if (e.attempts < MAX_FLUSH_ATTEMPTS) this.add(e);
  }

  private async write(day: string, entries: Entry[]): Promise<void> {
    await this.db.transaction(async (m) => {
      // Un solo writer per volta: il conteggio delle righe del giorno resta valido fino al commit.
      await m.query("select pg_advisory_xact_lock(hashtext('access_observations'))");
      const updated = (await m.query(UPDATE_EXISTING, [day, ...columns(entries)])) as { idx: string }[];
      const done = new Set(updated.map((u) => Number(u.idx)));
      const fresh = entries.filter((_e, i) => !done.has(i + 1));
      if (fresh.length === 0) return;
      const counted = (await m.query(
        'select kind, count(*)::int as n from access_observations where day = $1 group by kind',
        [day],
      )) as { kind: ObservationKind; n: number }[];
      const room = new Map<ObservationGroup, number>(
        (Object.keys(DAILY_ROW_CAPS) as ObservationGroup[]).map((g) => [g, DAILY_ROW_CAPS[g]]),
      );
      for (const c of counted) room.set(groupOf(c.kind), (room.get(groupOf(c.kind)) ?? 0) - c.n);
      // Chiave unica per lotto: ON CONFLICT non puo' toccare due volte la stessa riga.
      const batch = new Map<string, Entry>();
      const merge = (e: Entry) => {
        const k = entryKey(e.row);
        const o = batch.get(k);
        if (!o) return void batch.set(k, { ...e });
        o.count += e.count;
        o.firstSeen = Math.min(o.firstSeen, e.firstSeen);
        o.lastSeen = Math.max(o.lastSeen, e.lastSeen);
      };
      for (const e of fresh) {
        const group = groupOf(e.row.kind);
        const left = room.get(group) ?? 0;
        if (e.row.origin === OTHER && e.row.path === OTHER) {
          // Gia' "(altro)": sempre ammessa (al piu' una per superficie/tipo/status/giorno).
          merge(e);
        } else if (left > 0) {
          merge(e);
          room.set(group, left - 1);
        } else {
          merge({ ...e, row: otherRow(e.row) });
        }
      }
      const all = [...batch.values()];
      await m.query(UPSERT, [day, ...columns(all)]);
    });
  }
}

/** Colonne come array paralleli per unnest(): una sola query per lotto. */
function columns(entries: Entry[]): unknown[] {
  return [
    entries.map((e) => e.row.surface),
    entries.map((e) => e.row.kind),
    entries.map((e) => e.row.status),
    entries.map((e) => e.row.keyId),
    entries.map((e) => e.row.origin),
    entries.map((e) => e.row.referer),
    entries.map((e) => e.row.path),
    entries.map((e) => e.row.ipTrunc),
    entries.map((e) => e.row.userAgent),
    entries.map((e) => e.count),
    entries.map((e) => new Date(e.firstSeen).toISOString()),
    entries.map((e) => new Date(e.lastSeen).toISOString()),
  ];
}

const INPUT = `select * from unnest($2::text[], $3::text[], $4::int[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[],
    $10::text[], $11::bigint[], $12::timestamptz[], $13::timestamptz[])
  with ordinality as t(surface, kind, status, key_id, origin, referer, path, ip_trunc, user_agent, cnt, first_seen, last_seen, idx)`;

// UPDATE dentro una CTE: il comando di primo livello e' una SELECT, quindi il
// driver ritorna sempre le righe (TypeORM per UPDATE ritornerebbe [righe, conteggio]).
const UPDATE_EXISTING = `with input as (${INPUT}), upd as (
  update access_observations a
     set count = a.count + i.cnt, first_seen = least(a.first_seen, i.first_seen), last_seen = greatest(a.last_seen, i.last_seen)
    from input i
   where a.day = $1::date and a.surface = i.surface and a.kind = i.kind and a.status = i.status
     and coalesce(a.key_id, '') = coalesce(i.key_id, '') and a.origin = i.origin and a.referer = i.referer
     and a.path = i.path and a.ip_trunc = i.ip_trunc and a.user_agent = i.user_agent
  returning i.idx)
  select idx from upd`;

const UPSERT = `with input as (${INPUT})
  insert into access_observations (surface, kind, status, key_id, origin, referer, path, ip_trunc, user_agent, day, count, first_seen, last_seen)
  select surface, kind, status, key_id, origin, referer, path, ip_trunc, user_agent, $1::date, cnt, first_seen, last_seen from input
  on conflict (surface, kind, status, coalesce(key_id, ''), origin, referer, path, ip_trunc, user_agent, day)
  do update set count = access_observations.count + excluded.count,
                first_seen = least(access_observations.first_seen, excluded.first_seen),
                last_seen = greatest(access_observations.last_seen, excluded.last_seen)`;
