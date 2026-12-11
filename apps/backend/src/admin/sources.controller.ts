import { Body, Controller, Get, Inject, NotFoundException, Param, Put, Req } from '@nestjs/common';
import { IsBoolean, IsNumber, IsString, Max, MaxLength, Min } from 'class-validator';
import type { Request } from 'express';
import { DataSource } from 'typeorm';
import type { AccessPublisher } from '../access/public-keys.service.js';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { EgressError, validateSourceUrl } from '../datasets/egress/safe-fetch.js';
import { SETTINGS_CHANGED_CHANNEL } from '../datasets/import-queue.js';
import { Scope, Surface } from '../http/surface.decorator.js';
import { BOOTSTRAP_CONFIG } from '../shared/shared.module.js';
import { ADMIN_PUBLISHER } from './admin-api.tokens.js';
import { actorOf, assertDataset, mapErrors } from './admin-http.js';
import { badRequest, validateImportCron } from './admin-validation.js';
import { AdminAuditService } from './audit/admin-audit.service.js';
import { ADMIN_SCOPES } from './auth/admin-scopes.js';

export class UpdateSourceDto {
  @IsString()
  @MaxLength(2048)
  url!: string;

  @IsString()
  @MaxLength(100)
  cron!: string;

  @IsBoolean()
  enabled!: boolean;

  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(1)
  minRatio!: number;
}

export interface SourceView {
  dataset: string;
  url: string;
  cron: string;
  enabled: boolean;
  minRatio: number;
}

interface SourceRow {
  dataset: string;
  url: string;
  cron: string;
  enabled: boolean;
  min_ratio: string | number;
}

const toView = (r: SourceRow): SourceView => ({
  dataset: r.dataset,
  url: r.url,
  cron: r.cron,
  enabled: r.enabled,
  minRatio: Number(r.min_ratio),
});

/** Valori modificabili (audit before/after, il dataset e' il target). */
const settingsOf = (v: SourceView) => ({ url: v.url, cron: v.cron, enabled: v.enabled, minRatio: v.minRatio });

const COLUMNS = 'dataset, url, cron, enabled, min_ratio';

/**
 * Sorgenti dei dataset (dataset_sources). La modifica valida l'URL con le
 * regole di egress (§5.4.4) e il cron, scrive l'audit nella stessa
 * transazione e pubblica `settings:changed` (il worker ripianifica l'import).
 */
@Surface('admin')
@Controller('api/admin/sources')
export class SourcesController {
  constructor(
    private readonly ds: DataSource,
    private readonly audit: AdminAuditService,
    @Inject(ADMIN_PUBLISHER) private readonly publisher: AccessPublisher,
    @Inject(BOOTSTRAP_CONFIG) private readonly cfg: BootstrapConfig,
  ) {}

  @Get()
  @Scope(ADMIN_SCOPES.read)
  async list(): Promise<SourceView[]> {
    const rows = (await this.ds.query(`select ${COLUMNS} from dataset_sources order by dataset`)) as SourceRow[];
    return rows.map(toView);
  }

  @Put(':dataset')
  @Scope(ADMIN_SCOPES.write)
  async update(@Param('dataset') dataset: string, @Body() body: UpdateSourceDto, @Req() req: Request): Promise<SourceView> {
    assertDataset(dataset);
    try {
      validateSourceUrl(body.url, this.cfg.egressInternalAllow);
    } catch (err) {
      if (err instanceof EgressError) throw badRequest(`URL della sorgente non valido: ${err.message} (${err.reason})`);
      throw err;
    }
    const cron = await mapErrors(async () => validateImportCron(body.cron));
    const actor = actorOf(req);
    const after = await this.ds.transaction(async (m) => {
      const rows = (await m.query(`select ${COLUMNS} from dataset_sources where dataset = $1 for update`, [dataset])) as SourceRow[];
      const before = rows[0];
      if (!before) throw new NotFoundException();
      const updated = (await m.query(
        `update dataset_sources set url = $2, cron = $3, enabled = $4, min_ratio = $5 where dataset = $1 returning ${COLUMNS}`,
        [dataset, body.url, cron, body.enabled, body.minRatio],
      )) as [SourceRow[], number];
      const view = toView(updated[0][0] as SourceRow);
      await this.audit.log({ actor, action: 'sources.update', target: dataset, before: settingsOf(toView(before)), after: settingsOf(view) }, m);
      return view;
    });
    await this.publisher.publish(SETTINGS_CHANGED_CHANNEL, 'dataset_sources');
    return after;
  }
}
