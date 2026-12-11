import { Catch, HttpException, Logger, NotFoundException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Request, Response } from 'express';

/** Hook per registrare i rifiuti (iniettato da Task 11); mai bloccante per la risposta. */
export type RejectHook = (req: Request, status: number, kind: 'bad_path' | 'method_not_allowed' | 'not_found' | 'legacy') => void;

const logger = new Logger('JsonErrorFilter');

/** Messaggi generici: il body e' informativo, il contratto e' lo status (spec §5.4.8). */
const STATUS_MESSAGES: Record<number, string> = {
  400: 'richiesta non valida',
  401: 'non autorizzato',
  403: 'accesso negato',
  404: 'risorsa non trovata',
  405: 'metodo non consentito',
  408: 'tempo scaduto',
  409: 'conflitto',
  413: 'richiesta troppo grande',
  415: 'tipo di contenuto non supportato',
  429: 'troppe richieste',
  500: 'errore interno',
  503: 'servizio non disponibile',
};

export function messageForStatus(status: number): string {
  return STATUS_MESSAGES[status] ?? (status < 500 ? 'richiesta non valida' : 'errore interno');
}

const SECURITY_HEADERS: ReadonlyArray<[string, string]> = [
  ['X-Content-Type-Options', 'nosniff'],
  ['Referrer-Policy', 'no-referrer'],
  ['X-Frame-Options', 'DENY'],
  ['Content-Security-Policy', "default-src 'none'"],
];

export function setSecurityHeaders(res: Response): void {
  for (const [name, value] of SECURITY_HEADERS) res.setHeader(name, value);
}

/** Unico modo di scrivere un errore: { errore }, no-store, header di sicurezza. */
export function writeJsonError(res: Response, status: number, message: string): void {
  if (res.headersSent) {
    // Risposta gia' iniziata: non si puo' piu' cambiare lo status, si chiude.
    res.destroy();
    return;
  }
  setSecurityHeaders(res);
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json({ errore: message });
}

/** Chiama l'hook senza mai lasciarne propagare errori (sincroni o asincroni). */
export function notifyReject(hook: RejectHook | undefined, req: Request, status: number, kind: Parameters<RejectHook>[2]): void {
  if (!hook) return;
  const onError = (err: unknown) =>
    logger.error(`onReject fallito: ${err instanceof Error ? err.message : String(err)}`);
  try {
    const result: unknown = hook(req, status, kind);
    if (result instanceof Promise) result.catch(onError);
  } catch (err) {
    onError(err);
  }
}

/** Path senza query string: la query puo' contenere chiavi o dati personali. */
function pathOnly(url: string): string {
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

/** Messaggio esplicito solo se l'eccezione porta { errore: string } (opt-in, mai 5xx). */
function explicitMessage(exception: HttpException): string | undefined {
  const body = exception.getResponse();
  if (typeof body === 'object' && body !== null && 'errore' in body) {
    const errore = (body as { errore: unknown }).errore;
    if (typeof errore === 'string' && errore.trim() !== '') return errore;
  }
  return undefined;
}

/**
 * Filtro globale: ogni errore diventa status + { errore }, Cache-Control:
 * no-store, mai stack o messaggi interni. Il 404 di routing (nessuna route
 * trovata: req.route assente) e' notificato a onReject come not_found.
 */
@Catch()
export class JsonErrorFilter implements ExceptionFilter {
  constructor(private readonly onReject?: RejectHook) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();

    let status = exception instanceof HttpException ? exception.getStatus() : 500;
    if (!Number.isInteger(status) || status < 400 || status > 599) status = 500;

    if (status >= 500) {
      logger.error(
        `${req.method} ${pathOnly(req.originalUrl)}: ${exception instanceof Error ? (exception.stack ?? exception.message) : String(exception)}`,
      );
    }

    if (status === 404 && exception instanceof NotFoundException && req.route === undefined) {
      notifyReject(this.onReject, req, 404, 'not_found');
    }

    const message = (status < 500 && exception instanceof HttpException && explicitMessage(exception)) || messageForStatus(status);
    writeJsonError(res, status, message);
  }
}
