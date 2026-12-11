import {
  Controller,
  Get,
  HttpCode,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import type { Request } from 'express';
import { DataSource } from 'typeorm';
import { DatasetVersionsService } from '../datasets/dataset-versions.service.js';
import { IMPORT_JOB_OPTIONS, MANUAL_IMPORT_JOB_OPTIONS, type ImportJobData } from '../datasets/import-queue.js';
import { Scope, Surface } from '../http/surface.decorator.js';
import { ImportQueueHolder } from './admin-api.tokens.js';
import { actorOf, assertDataset, mapErrors } from './admin-http.js';
import { AdminAuditService } from './audit/admin-audit.service.js';
import { ADMIN_SCOPES } from './auth/admin-scopes.js';

export class ImportRunsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export interface ImportRunView {
  id: string;
  trigger: 'cron' | 'manual';
  status: 'running' | 'succeeded' | 'pending_confirmation' | 'unchanged' | 'rejected' | 'failed';
  startedAt: Date;
  finishedAt: Date | null;
  rows: number | null;
  error: string | null;
  versionId: string | null;
  /** Stato attuale della versione prodotta (es. pending_confirmation → confermabile). */
  versionStatus: string | null;
}

interface RunRow {
  id: string;
  trigger: ImportRunView['trigger'];
  status: ImportRunView['status'];
  started_at: Date;
  finished_at: Date | null;
  rows: number | null;
  error: string | null;
  version_id: string | null;
  version_status: string | null;
}

const DEFAULT_LIMIT = 50;

/**
 * Import dei dataset: avvio manuale (job BullMQ `{dataset, trigger: 'manual'}`
 * con le stesse opzioni di retry dei job pianificati), storico, conferma di
 * una versione sotto soglia e rollback (audit nel servizio versioni).
 */
@Surface('admin')
@Controller('api/admin/imports')
export class ImportsController {
  private readonly logger = new Logger('ImportsController');

  constructor(
    private readonly ds: DataSource,
    private readonly versions: DatasetVersionsService,
    private readonly queue: ImportQueueHolder,
    private readonly audit: AdminAuditService,
  ) {}

  @Post(':dataset/run')
  @HttpCode(202)
  @Scope(ADMIN_SCOPES.write)
  async run(@Param('dataset') dataset: string, @Req() req: Request): Promise<{ jobId: string | null }> {
    assertDataset(dataset);
    const data: ImportJobData = { dataset: 'scuole', trigger: 'manual' };
    let jobId: string | null;
    try {
      // Id deterministico: con un import manuale gia' in coda BullMQ restituisce quello.
      jobId = (await this.queue.get().add('import', data, { ...IMPORT_JOB_OPTIONS, ...MANUAL_IMPORT_JOB_OPTIONS })).id ?? null;
    } catch (err) {
      this.logger.error(`import manuale non accodato: ${err instanceof Error ? err.message : String(err)}`);
      throw new ServiceUnavailableException({ errore: 'coda di import non raggiungibile, riprovare piu\' tardi' });
    }
    await this.audit.log({ actor: actorOf(req), action: 'imports.run', target: dataset, after: { jobId } });
    return { jobId };
  }

  @Get(':dataset')
  @Scope(ADMIN_SCOPES.read)
  async history(@Param('dataset') dataset: string, @Query() query: ImportRunsQueryDto): Promise<ImportRunView[]> {
    assertDataset(dataset);
    const rows = (await this.ds.query(
      `select r.id, r.trigger, r.status, r.started_at, r.finished_at, r.rows, r.error, r.version_id, v.status as version_status
         from import_runs r left join dataset_versions v on v.id = r.version_id
        where r.dataset = $1 order by r.started_at desc, r.id desc limit $2`,
      [dataset, query.limit ?? DEFAULT_LIMIT],
    )) as RunRow[];
    return rows.map((r) => ({
      id: r.id,
      trigger: r.trigger,
      status: r.status,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      rows: r.rows,
      error: r.error,
      versionId: r.version_id,
      versionStatus: r.version_status,
    }));
  }

  @Post(':dataset/versions/:id/confirm')
  @HttpCode(200)
  @Scope(ADMIN_SCOPES.write)
  async confirm(
    @Param('dataset') dataset: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<{ activeVersionId: string }> {
    assertDataset(dataset);
    await mapErrors(() => this.versions.confirm(dataset, id, actorOf(req)));
    return { activeVersionId: id };
  }

  @Post(':dataset/rollback')
  @HttpCode(200)
  @Scope(ADMIN_SCOPES.write)
  async rollback(@Param('dataset') dataset: string, @Req() req: Request): Promise<{ activeVersionId: string }> {
    assertDataset(dataset);
    const activeVersionId = await mapErrors(() => this.versions.rollback(dataset, actorOf(req)));
    return { activeVersionId };
  }
}
