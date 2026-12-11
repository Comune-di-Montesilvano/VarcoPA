import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Req, type PipeTransform } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { PublicKeysService, type PublicKeyRecord } from '../access/public-keys.service.js';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { Scope, Surface } from '../http/surface.decorator.js';
import { BOOTSTRAP_CONFIG } from '../shared/shared.module.js';
import { actorOf, mapErrors } from './admin-http.js';
import { adminKeyOrigin, badRequest } from './admin-validation.js';
import { ADMIN_SCOPES } from './auth/admin-scopes.js';

/** Id di una chiave pubblica: 16 caratteri base32 (public-key.format). */
const KEY_ID = /^[A-Z2-7]{16}$/;

export class KeyIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (typeof value !== 'string' || !KEY_ID.test(value)) throw badRequest('id chiave non valido');
    return value;
  }
}

export class CreatePublicKeyDto {
  @IsString()
  @MaxLength(100)
  name!: string;

  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  origins!: string[];

  @IsBoolean()
  allowServer!: boolean;
}

export class UpdatePublicKeyDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  origins?: string[];

  @IsOptional()
  @IsBoolean()
  allowServer?: boolean;
}

/**
 * Chiavi pubbliche (spec §5.4.2). Il token si vede alla creazione e con
 * reveal (solo ruolo admin, audit `public_key.reveal`); mai nelle liste.
 * Audit e `access:changed` sono del servizio, nella stessa transazione.
 */
@Surface('admin')
@Controller('api/admin/public-keys')
export class PublicKeysController {
  constructor(
    private readonly keys: PublicKeysService,
    @Inject(BOOTSTRAP_CONFIG) private readonly cfg: BootstrapConfig,
  ) {}

  @Get()
  @Scope(ADMIN_SCOPES.read)
  list(): Promise<PublicKeyRecord[]> {
    return this.keys.list();
  }

  @Post()
  @Scope(ADMIN_SCOPES.write)
  create(@Body() body: CreatePublicKeyDto, @Req() req: Request): Promise<{ record: PublicKeyRecord; token: string }> {
    return mapErrors(async () => {
      const origins = body.origins.map((o) => adminKeyOrigin(o, this.cfg.nodeEnv));
      return this.keys.create({ name: body.name, origins, allowServer: body.allowServer }, actorOf(req));
    });
  }

  /** Rivela un segreto: GET ma scope di scrittura (viewer → 403), no-store dalla guardia. */
  @Get(':id/reveal')
  @Scope(ADMIN_SCOPES.write)
  async reveal(@Param('id', KeyIdPipe) id: string, @Req() req: Request): Promise<{ token: string }> {
    return { token: await mapErrors(() => this.keys.reveal(id, actorOf(req))) };
  }

  @Patch(':id')
  @Scope(ADMIN_SCOPES.write)
  update(@Param('id', KeyIdPipe) id: string, @Body() body: UpdatePublicKeyDto, @Req() req: Request): Promise<PublicKeyRecord> {
    return mapErrors(async () => {
      const origins = body.origins?.map((o) => adminKeyOrigin(o, this.cfg.nodeEnv));
      if (body.name === undefined && body.origins === undefined && body.allowServer === undefined) {
        throw badRequest('nessun campo da modificare (name, origins, allowServer)');
      }
      const patch = {
        ...(body.name === undefined ? {} : { name: body.name }),
        ...(origins === undefined ? {} : { origins }),
        ...(body.allowServer === undefined ? {} : { allowServer: body.allowServer }),
      };
      return this.keys.update(id, patch, actorOf(req));
    });
  }

  @Post(':id/revoke')
  @HttpCode(204)
  @Scope(ADMIN_SCOPES.write)
  async revoke(@Param('id', KeyIdPipe) id: string, @Req() req: Request): Promise<void> {
    await mapErrors(() => this.keys.revoke(id, actorOf(req)));
  }
}
