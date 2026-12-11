import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import type { ObservationKind } from '../access/access-policy.js';
import { dayOf } from '../access/observations.service.js';
import type { Role } from '../config/bootstrap-config.js';

export const OBSERVATION_KINDS: readonly ObservationKind[] = [
  'no_key',
  'unknown_key',
  'origin_not_allowed',
  'bad_path',
  'method_not_allowed',
  'not_found',
  'rate_limited',
  'login_failed',
  'legacy',
  'forbidden_role',
  'bad_request',
];
export const OBSERVATION_SURFACES: readonly Role[] = ['public', 'private', 'admin'];

/** Tetto delle righe aggregate restituite (le piu' recenti per last_seen). */
export const OBSERVATIONS_MAX_ROWS = 1000;
export const OBSERVATIONS_DEFAULT_DAYS = 7;

/** Finestra in giorni (Europe/Rome), 1..90 come la retention. */
export class ObservationDaysDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(90)
  days?: number;
}

export class ObservationsQueryDto extends ObservationDaysDto {
  @IsOptional()
  @IsIn(OBSERVATION_SURFACES)
  surface?: Role;

  @IsOptional()
  @IsIn(OBSERVATION_KINDS)
  kind?: ObservationKind;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(100)
  @Max(599)
  status?: number;
}

export interface ObservationAggregate {
  surface: Role;
  kind: ObservationKind;
  status: number;
  keyId: string | null;
  origin: string;
  referer: string;
  path: string;
  ipTrunc: string;
  /** User-agent troncato: solo con `withUserAgent` (vista legacy), altrimenti assente. */
  userAgent?: string;
  count: number;
  firstSeen: Date;
  lastSeen: Date;
}

export interface ObservationsPage {
  items: ObservationAggregate[];
  /** true se le combinazioni erano piu' di OBSERVATIONS_MAX_ROWS (restano le piu' recenti). */
  truncated: boolean;
}

export interface QueryDb {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

interface Row {
  surface: Role;
  kind: ObservationKind;
  status: number;
  key_id: string | null;
  origin: string;
  referer: string;
  path: string;
  ip_trunc: string;
  user_agent?: string;
  count: string;
  first_seen: Date;
  last_seen: Date;
}

/** Primo giorno (YYYY-MM-DD, Europe/Rome) di una finestra di `days` giorni che include oggi. */
export function windowStart(days: number, now: number = Date.now()): string {
  return dayOf(now - (days - 1) * 24 * 60 * 60 * 1000);
}

/**
 * Osservazioni aggregate su (surface, kind, status, key_id, origin, referer,
 * path, ip_trunc) negli ultimi `days` giorni (Europe/Rome): somma dei
 * contatori, primo e ultimo visto. Ordinate per ultimo visto, al piu'
 * OBSERVATIONS_MAX_ROWS righe. Con `withUserAgent` anche il user-agent entra
 * nell'aggregazione (solo vista legacy: altrove moltiplicherebbe le righe).
 */
export async function aggregateObservations(
  db: QueryDb,
  f: { surface?: Role; kind?: ObservationKind; status?: number; days?: number; withUserAgent?: boolean },
): Promise<ObservationsPage> {
  const ua = f.withUserAgent === true ? ', user_agent' : '';
  const rows = (await db.query(
    `select surface, kind, status, key_id, origin, referer, path, ip_trunc${ua},
            sum(count)::text as count, min(first_seen) as first_seen, max(last_seen) as last_seen
       from access_observations
      where day >= $1::date
        and ($2::text is null or surface = $2)
        and ($3::text is null or kind = $3)
        and ($4::int is null or status = $4)
      group by surface, kind, status, key_id, origin, referer, path, ip_trunc${ua}
      order by max(last_seen) desc, sum(count) desc
      limit $5`,
    [
      windowStart(f.days ?? OBSERVATIONS_DEFAULT_DAYS),
      f.surface ?? null,
      f.kind ?? null,
      f.status ?? null,
      OBSERVATIONS_MAX_ROWS + 1,
    ],
  )) as Row[];
  return {
    truncated: rows.length > OBSERVATIONS_MAX_ROWS,
    items: rows.slice(0, OBSERVATIONS_MAX_ROWS).map((r) => ({
      surface: r.surface,
      kind: r.kind,
      status: r.status,
      keyId: r.key_id,
      origin: r.origin,
      referer: r.referer,
      path: r.path,
      ipTrunc: r.ip_trunc,
      ...(f.withUserAgent === true ? { userAgent: r.user_agent ?? '' } : {}),
      count: Number(r.count),
      firstSeen: r.first_seen,
      lastSeen: r.last_seen,
    })),
  };
}
