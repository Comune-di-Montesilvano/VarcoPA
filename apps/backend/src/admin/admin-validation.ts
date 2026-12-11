import { BadRequestException, ValidationPipe, type ValidationError } from '@nestjs/common';
import { CronExpressionParser } from 'cron-parser';
import { normalizeOrigin, PublicKeyInputError } from '../access/public-keys.service.js';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { IMPORT_TIMEZONE } from '../datasets/import-queue.js';

/** Input admin non valido: il messaggio (senza segreti) torna al client come 400 { errore }. */
export class AdminInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdminInputError';
  }
}

/** 400 con messaggio esplicito (JsonErrorFilter lo usa solo se porta { errore }). */
export const badRequest = (message: string) => new BadRequestException({ errore: message });

/** Intervallo minimo tra due import pianificati. */
export const MIN_CRON_INTERVAL_MIN = 15;
const MAX_CRON_LENGTH = 100;

/**
 * Cron dell'import, validato con cron-parser (la libreria usata da BullMQ per
 * i job ripetibili): esattamente 5 campi (niente secondi ne' alias), almeno
 * un'occorrenza futura, mai piu' di un'esecuzione ogni 15 minuti. Ritorna il
 * cron con gli spazi normalizzati.
 *
 * Il passo minimo si ricava dai campi (minuti x ore): distanza tra minuti
 * consecutivi della stessa ora e, se esistono due ore consecutive (anche
 * 23 → 0, prudenzialmente), dall'ultimo minuto di un'ora al primo della successiva.
 */
export function validateImportCron(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > MAX_CRON_LENGTH) throw new AdminInputError('cron non valido');
  const fields = raw.trim().split(/\s+/);
  if (fields.length !== 5) throw new AdminInputError('cron non valido: servono 5 campi (minuto ora giorno mese giorno-settimana)');
  const cron = fields.join(' ');
  let minutes: number[];
  let hours: number[];
  try {
    const expr = CronExpressionParser.parse(cron, { tz: IMPORT_TIMEZONE });
    expr.next();
    minutes = [...expr.fields.minute.values].map(Number).sort((a, b) => a - b);
    hours = [...expr.fields.hour.values].map(Number).sort((a, b) => a - b);
  } catch {
    throw new AdminInputError('cron non valido');
  }
  const gaps: number[] = [];
  for (let i = 1; i < minutes.length; i++) gaps.push(minutes[i]! - minutes[i - 1]!);
  const hourSet = new Set(hours);
  if (hours.some((h) => hourSet.has((h + 1) % 24))) gaps.push(60 - minutes[minutes.length - 1]! + minutes[0]!);
  if (gaps.some((g) => g < MIN_CRON_INTERVAL_MIN)) {
    throw new AdminInputError(`cron troppo frequente: al massimo un import ogni ${MIN_CRON_INTERVAL_MIN} minuti`);
  }
  return cron;
}

/**
 * Origine ammessa per una chiave pubblica: forma canonica `https://host[:porta]`
 * (normalizeOrigin: niente path, query, frammento, credenziali, host minuscolo),
 * oppure `http://localhost:<porta>` solo fuori da production.
 */
export function adminKeyOrigin(raw: unknown, nodeEnv: BootstrapConfig['nodeEnv']): string {
  let origin: string;
  try {
    origin = normalizeOrigin(raw);
  } catch (err) {
    throw new AdminInputError(err instanceof PublicKeyInputError ? err.message : 'origine non valida');
  }
  const url = new URL(origin);
  if (url.protocol === 'https:') return origin;
  if (nodeEnv !== 'production' && url.hostname === 'localhost' && url.port !== '') return origin;
  throw new AdminInputError(`origine non valida: ${JSON.stringify(origin.slice(0, 80))} (atteso https://host[:porta])`);
}

/** Nomi di campo (anche annidati) in errore: solo caratteri sicuri, al piu' 5. */
function fieldNames(errors: ValidationError[], prefix = ''): string[] {
  return errors.flatMap((e) => {
    const name = `${prefix}${String(e.property).replace(/[^A-Za-z0-9_]/g, '?').slice(0, 40)}`;
    return e.children && e.children.length > 0 ? fieldNames(e.children, `${name}.`) : [name];
  });
}

/**
 * ValidationPipe del solo listener admin: whitelist e campi sconosciuti
 * rifiutati; il 400 nomina i campi, mai i valori ricevuti.
 */
export function adminValidationPipe(): ValidationPipe {
  return new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    validationError: { target: false, value: false },
    exceptionFactory: (errors) => {
      const names = [...new Set(fieldNames(errors))].slice(0, 5);
      return badRequest(`richiesta non valida: ${names.join(', ')}`);
    },
  });
}
