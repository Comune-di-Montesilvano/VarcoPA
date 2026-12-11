import { Body, ConflictException, Controller, Get, Inject, Put, Query, Req } from '@nestjs/common';
import { IsIn } from 'class-validator';
import type { Request } from 'express';
import { DataSource } from 'typeorm';
import type { AccessMode } from '../access/access-policy.js';
import { ACCESS_CHANGED_CHANNEL, type AccessPublisher } from '../access/public-keys.service.js';
import { Scope, Surface } from '../http/surface.decorator.js';
import { AppSettingsService } from '../settings/app-settings.service.js';
import { ADMIN_PUBLISHER } from './admin-api.tokens.js';
import { actorOf } from './admin-http.js';
import { AdminAuditService } from './audit/admin-audit.service.js';
import { ADMIN_SCOPES } from './auth/admin-scopes.js';
import { aggregateObservations, ObservationsQueryDto, type ObservationsPage } from './observations.query.js';

const ACCESS_MODES: readonly AccessMode[] = ['observe', 'enforce'];
const MODE_KEY = 'public.accessMode';

export class AccessModeDto {
  @IsIn(ACCESS_MODES)
  mode!: AccessMode;
}

/** Modalita' valida o default (un valore salvato non valido non arriva mai alla UI). */
export async function readAccessMode(settings: AppSettingsService): Promise<AccessMode> {
  const mode = await settings.get<unknown>(MODE_KEY);
  return mode === 'enforce' ? 'enforce' : 'observe';
}

/**
 * Modalita' di accesso del pubblico (osservazione / obbligatoria) e vista
 * "Accessi non autorizzati" (spec §5.4.2-bis). La modifica della modalita'
 * scrive setting e audit nella stessa transazione e pubblica `access:changed`.
 */
@Surface('admin')
@Controller('api/admin/access')
export class AccessController {
  constructor(
    private readonly ds: DataSource,
    private readonly settings: AppSettingsService,
    private readonly audit: AdminAuditService,
    @Inject(ADMIN_PUBLISHER) private readonly publisher: AccessPublisher,
  ) {}

  @Get('mode')
  @Scope(ADMIN_SCOPES.read)
  async mode(): Promise<{ mode: AccessMode; activeKeys: number }> {
    const [mode, rows] = await Promise.all([
      readAccessMode(this.settings),
      this.ds.query(`select count(*)::int as n from public_keys where status = 'active'`) as Promise<{ n: number }[]>,
    ]);
    return { mode, activeKeys: rows[0]?.n ?? 0 };
  }

  @Put('mode')
  @Scope(ADMIN_SCOPES.write)
  async setMode(@Body() body: AccessModeDto, @Req() req: Request): Promise<{ mode: AccessMode }> {
    const actor = actorOf(req);
    await this.ds.transaction(async (m) => {
      // Lock della riga (se esiste): modifiche concorrenti registrano un before corretto.
      const rows = (await m.query(`select value from app_settings where key = $1 for update`, [MODE_KEY])) as { value: unknown }[];
      const before = rows[0]?.value === 'enforce' ? 'enforce' : 'observe';
      if (body.mode === 'enforce') {
        // Senza chiavi attive la modalita' obbligatoria bloccherebbe anche il sito.
        // FOR SHARE: una revoca concorrente (FOR UPDATE sulla riga) attende questa transazione.
        const active = (await m.query(`select id from public_keys where status = 'active' for share`)) as unknown[];
        if (active.length === 0) {
          throw new ConflictException({
            errore: 'nessuna chiave pubblica attiva: creare una chiave per il sito prima di attivare la modalita\' obbligatoria',
          });
        }
      }
      await m.query(
        `insert into app_settings (key, value, encrypted, updated_by, updated_at) values ($1, $2::jsonb, false, $3, now())
         on conflict (key) do update set value = excluded.value, encrypted = false, updated_by = excluded.updated_by, updated_at = now()`,
        [MODE_KEY, JSON.stringify(body.mode), actor],
      );
      await this.audit.log({ actor, action: 'access.mode', target: MODE_KEY, before: { mode: before }, after: { mode: body.mode } }, m);
    });
    await this.publisher.publish(ACCESS_CHANGED_CHANNEL, 'access_mode');
    return { mode: body.mode };
  }

  @Get('observations')
  @Scope(ADMIN_SCOPES.read)
  observations(@Query() query: ObservationsQueryDto): Promise<ObservationsPage> {
    // User-agent solo filtrando le legacy: cardinalita' bassa nella vista generale.
    return aggregateObservations(this.ds, { ...query, withUserAgent: query.kind === 'legacy' });
  }
}
