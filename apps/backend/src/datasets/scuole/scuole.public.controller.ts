import { Controller, Get, Inject, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Surface } from '../../http/surface.decorator.js';
import { ScuoleQueryService, parseScuoleFilter, sendScuole } from './scuole.query.js';

/**
 * GET /public/scuole, al posto di scuole.php (spec §5.3). Nessuna validazione
 * della query: form.io invia parametri extra (skip, sort, select) che vanno
 * ignorati, mai 400. HEAD e' servito da Express come GET senza body.
 */
@Surface('public')
@Controller('public/scuole')
export class ScuolePublicController {
  constructor(@Inject(ScuoleQueryService) private readonly scuole: ScuoleQueryService) {}

  @Get()
  async list(@Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    sendScuole(res, await this.scuole.search(parseScuoleFilter(query)));
  }
}
