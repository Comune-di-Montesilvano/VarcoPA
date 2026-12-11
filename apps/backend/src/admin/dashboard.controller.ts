import { Controller, Get } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { AccessMode } from '../access/access-policy.js';
import { Scope, Surface } from '../http/surface.decorator.js';
import { AppSettingsService, SETTING_DEFAULTS } from '../settings/app-settings.service.js';
import { readAccessMode } from './access.controller.js';
import { ADMIN_SCOPES } from './auth/admin-scopes.js';
import { windowStart } from './observations.query.js';

export type DatasetAlert = 'import_failed' | 'import_rejected' | 'stale' | 'pending_confirmation' | 'no_active_version';

export interface DatasetStatus {
  dataset: string;
  activeVersionId: string | null;
  rows: number | null;
  activatedAt: Date | null;
  lastRun: { status: string; finishedAt: Date | null; error: string | null } | null;
  alerts: DatasetAlert[];
}

export interface DashboardView {
  datasets: DatasetStatus[];
  /** Client legacy distinti (origine, referer, IP troncato) negli ultimi 7 giorni. */
  legacyCallers7d: number;
  /** Chiamate non autorizzate a public/private (somma dei contatori, escluse le legacy) negli ultimi 7 giorni. */
  unknownAccess7d: number;
  /** Richieste rifiutate sul listener admin (somma dei contatori) negli ultimi 7 giorni. */
  adminRejected7d: number;
  accessMode: AccessMode;
}

interface DatasetRow {
  dataset: string;
  version_id: string | null;
  row_count: number | null;
  activated_at: Date | null;
  /** Ultima verifica della sorgente con contenuto identico alla versione attiva (import unchanged). */
  confirmed_at: Date | null;
  run_status: string | null;
  run_finished_at: Date | null;
  run_error: string | null;
  pending: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 7;

/**
 * Dati vecchi: ne' attivati ne' riconfermati (import con contenuto identico,
 * esito unchanged) negli ultimi `staleDays` giorni.
 */
function isStale(r: DatasetRow, now: number, staleDays: number): boolean {
  const times = [r.activated_at, r.confirmed_at].filter((d): d is Date => d !== null).map((d) => new Date(d).getTime());
  return times.length === 0 || now - Math.max(...times) > staleDays * DAY_MS;
}

/** `alerts.staleDays` come numero > 0; altrimenti il default (3). */
async function staleDays(settings: AppSettingsService): Promise<number> {
  const n = Number(await settings.get<unknown>('alerts.staleDays'));
  return Number.isFinite(n) && n > 0 ? n : SETTING_DEFAULTS['alerts.staleDays'];
}

/**
 * Stato sintetico (spec §5.2): per dataset versione attiva e ultimo import,
 * con gli allarmi import_failed (ultimo run fallito), stale (attivazione piu'
 * vecchia di alerts.staleDays), pending_confirmation (versione sotto soglia in
 * attesa), no_active_version; contatori legacy e accessi non autorizzati.
 */
@Surface('admin')
@Controller('api/admin/dashboard')
export class DashboardController {
  constructor(
    private readonly ds: DataSource,
    private readonly settings: AppSettingsService,
  ) {}

  @Get()
  @Scope(ADMIN_SCOPES.read)
  async get(): Promise<DashboardView> {
    const [rows, counters, accessMode, stale] = await Promise.all([
      this.ds.query(
        `select s.dataset, a.version_id, v.row_count, v.activated_at,
                (select max(u.finished_at) from import_runs u
                  where u.dataset = s.dataset and u.status = 'unchanged' and u.version_id = a.version_id) as confirmed_at,
                r.status as run_status, r.finished_at as run_finished_at, r.error as run_error,
                exists (select 1 from dataset_versions p where p.dataset = s.dataset and p.status = 'pending_confirmation') as pending
           from dataset_sources s
           left join dataset_active a on a.dataset = s.dataset
           left join dataset_versions v on v.id = a.version_id
           left join lateral (
             select status, finished_at, error from import_runs where dataset = s.dataset order by started_at desc, id desc limit 1
           ) r on true
          order by s.dataset`,
      ) as Promise<DatasetRow[]>,
      this.ds.query(
        `select
           (select count(*) from (select distinct origin, referer, ip_trunc from access_observations
              where kind = 'legacy' and day >= $1::date) d)::int as legacy,
           (select coalesce(sum(count), 0) from access_observations
              where surface <> 'admin' and kind <> 'legacy' and day >= $1::date)::text as unknown,
           (select coalesce(sum(count), 0) from access_observations where surface = 'admin' and day >= $1::date)::text as admin`,
        [windowStart(WINDOW_DAYS)],
      ) as Promise<{ legacy: number; unknown: string; admin: string }[]>,
      readAccessMode(this.settings),
      staleDays(this.settings),
    ]);
    const now = Date.now();
    return {
      datasets: rows.map((r) => {
        const alerts: DatasetAlert[] = [];
        if (r.version_id === null) alerts.push('no_active_version');
        else if (isStale(r, now, stale)) alerts.push('stale');
        if (r.run_status === 'failed') alerts.push('import_failed');
        if (r.run_status === 'rejected') alerts.push('import_rejected');
        if (r.pending) alerts.push('pending_confirmation');
        return {
          dataset: r.dataset,
          activeVersionId: r.version_id,
          rows: r.row_count,
          activatedAt: r.activated_at,
          lastRun: r.run_status === null ? null : { status: r.run_status, finishedAt: r.run_finished_at, error: r.run_error },
          alerts,
        };
      }),
      legacyCallers7d: counters[0]?.legacy ?? 0,
      unknownAccess7d: Number(counters[0]?.unknown ?? 0),
      adminRejected7d: Number(counters[0]?.admin ?? 0),
      accessMode,
    };
  }
}
