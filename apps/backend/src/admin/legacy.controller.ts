import { Body, Controller, Get, Inject, NotFoundException, Post, Query, Req, Res, ConflictException } from '@nestjs/common';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import type { Request, Response } from 'express';
import { PublicKeysService, type PublicKeyRecord } from '../access/public-keys.service.js';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { Scope, Surface } from '../http/surface.decorator.js';
import { BOOTSTRAP_CONFIG } from '../shared/shared.module.js';
import { DataSource } from 'typeorm';
import { actorOf, mapErrors } from './admin-http.js';
import { adminKeyOrigin, badRequest } from './admin-validation.js';
import { AdminAuditService } from './audit/admin-audit.service.js';
import { ADMIN_SCOPES } from './auth/admin-scopes.js';
import { aggregateObservations, ObservationDaysDto, type ObservationsPage } from './observations.query.js';

export class EnrollLegacyDto {
  @IsString()
  @MaxLength(255)
  origin!: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Z2-7]{16}$/)
  keyId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;
}

/**
 * Client legacy (chiamate a /scuole.php, spec §5.3): vista delle osservazioni
 * `legacy` e azione "censisci", che porta l'origine registrata nella
 * configurazione delle chiavi: aggiunta a una chiave esistente (`keyId`, 200
 * `{record}`) o nuova chiave (`name`, 201 `{record, token}` come POST
 * /public-keys). Audit `legacy.enroll` oltre a quello della chiave.
 */
@Surface('admin')
@Controller('api/admin/legacy')
export class LegacyController {
  constructor(
    private readonly ds: DataSource,
    private readonly keys: PublicKeysService,
    private readonly audit: AdminAuditService,
    @Inject(BOOTSTRAP_CONFIG) private readonly cfg: BootstrapConfig,
  ) {}

  @Get()
  @Scope(ADMIN_SCOPES.read)
  list(@Query() query: ObservationDaysDto): Promise<ObservationsPage> {
    return aggregateObservations(this.ds, { kind: 'legacy', days: query.days });
  }

  @Post('enroll')
  @Scope(ADMIN_SCOPES.write)
  async enroll(
    @Body() body: EnrollLegacyDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ record: PublicKeyRecord; token?: string }> {
    if ((body.keyId === undefined) === (body.name === undefined)) throw badRequest('indicare keyId (chiave esistente) oppure name (nuova chiave)');
    const actor = actorOf(req);
    return mapErrors(async () => {
      const origin = adminKeyOrigin(body.origin, this.cfg.nodeEnv);
      if (body.keyId !== undefined) {
        const current = (await this.keys.list()).find((k) => k.id === body.keyId);
        if (!current) throw new NotFoundException({ errore: 'chiave pubblica non trovata' });
        if (current.status !== 'active') throw new ConflictException({ errore: 'chiave revocata' });
        const record = current.origins.includes(origin)
          ? current
          : await this.keys.update(current.id, { origins: [...current.origins, origin] }, actor);
        await this.audit.log({ actor, action: 'legacy.enroll', target: record.id, after: { origin } });
        res.status(200);
        return { record };
      }
      const created = await this.keys.create({ name: body.name as string, origins: [origin], allowServer: false }, actor);
      await this.audit.log({ actor, action: 'legacy.enroll', target: created.record.id, after: { origin } });
      res.status(201);
      return created;
    });
  }
}
