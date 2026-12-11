import { Controller, Get, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import { DataSource } from 'typeorm';
import { Scope, Surface } from '../http/surface.decorator.js';
import { ADMIN_SCOPES } from './auth/admin-scopes.js';

export class AuditQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;

  /** Cursore: id (bigserial, decimale) dell'ultima voce della pagina precedente. */
  @IsOptional()
  @Matches(/^[1-9][0-9]{0,17}$/)
  before?: string;
}

export interface AuditEntryView {
  id: string;
  at: Date;
  actor: string;
  action: string;
  target: string | null;
  before: unknown;
  after: unknown;
}

const DEFAULT_LIMIT = 100;

/**
 * Audit admin dal piu' recente, paginato per id: `before` e' l'id (stringa
 * decimale) dell'ultima voce ricevuta, `nextBefore` il cursore della pagina
 * successiva (null se finita). before/after sono gia' senza segreti
 * (AdminAuditService).
 */
@Surface('admin')
@Controller('api/admin/audit')
export class AuditController {
  constructor(private readonly ds: DataSource) {}

  @Get()
  @Scope(ADMIN_SCOPES.read)
  async list(@Query() query: AuditQueryDto): Promise<{ items: AuditEntryView[]; nextBefore: string | null }> {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const items = (await this.ds.query(
      `select id::text as id, at, actor, action, target, before, after from admin_audit
        where ($1::bigint is null or id < $1::bigint) order by id desc limit $2`,
      [query.before ?? null, limit],
    )) as AuditEntryView[];
    return { items, nextBefore: items.length === limit ? (items[items.length - 1]?.id ?? null) : null };
  }
}
