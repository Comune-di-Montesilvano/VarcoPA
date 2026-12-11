import { Controller, Get, Inject, Logger, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Surface } from '../../http/surface.decorator.js';
import { ScuoleQueryService, parseScuoleFilter, sendScuole, type ScuolaResponse } from './scuole.query.js';

const logger = new Logger('ScuolePublic');

/**
 * GET /public/scuole, al posto di scuole.php (spec §5.3). Nessuna validazione
 * della query: form.io invia parametri extra (skip, sort, select) che vanno
 * ignorati, mai 400. HEAD e' servito da Express come GET senza body.
 * Database non raggiungibile (o query fallita): 503 `{errore}` no-store come
 * senza versione attiva, non 500; il dettaglio va solo nel log.
 */
@Surface('public')
@Controller('public/scuole')
export class ScuolePublicController {
  constructor(@Inject(ScuoleQueryService) private readonly scuole: ScuoleQueryService) {}

  @Get()
  async list(@Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    let rows: ScuolaResponse[] | null;
    try {
      rows = await this.scuole.search(parseScuoleFilter(query));
    } catch (err) {
      logger.error(`lettura scuole fallita: ${err instanceof Error ? err.message : String(err)}`);
      rows = null;
    }
    sendScuole(res, rows);
  }
}
