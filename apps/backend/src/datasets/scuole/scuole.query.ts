import type { Response } from 'express';
import type { DataSource } from 'typeorm';
import { writeJsonError } from '../../http/error.filter.js';
import type { DatasetVersionsService } from '../dataset-versions.service.js';

/** Parametri accettati da GET /public/scuole (spec §5.3); gli altri sono ignorati. */
export interface ScuoleFilter {
  q?: string;
  provincia?: string;
  regione?: string;
  citta?: string;
  direttivo?: string;
  istituto?: string;
  grado?: string;
  limit?: string;
}

/** Elemento della risposta: stessi campi e stesso ordine di scuole.php. */
export interface ScuolaResponse {
  label: string;
  value: string;
  codice_scuola: string;
  nome_scuola: string;
  codice_istituto_riferimento: string;
  denominazione_istituto: string;
  grado_istruzione: string;
  comune: string;
  provincia: string;
  indirizzo: string;
  email: string;
  sede_direttivo: string;
}

export interface NormalizedFilter {
  q: string;
  provincia: string;
  regione: string;
  citta: string;
  direttivo: boolean;
  istituto: string;
  gradi: string[];
  limit: number;
}

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
/** Difesa in profondita': nessun filtro legittimo e' piu' lungo (troncato, mai 400). */
const MAX_PARAM_LENGTH = 200;
/** Ogni voce di grado e' un position() per riga: oltre queste si scartano (mai 400). */
const MAX_GRADI = 20;

/** Valore stringa proprio della query, trimmato; tutto il resto (array, oggetti, ereditati) vale ''. */
function rawParam(query: Record<string, unknown>, key: keyof ScuoleFilter): string {
  if (!Object.prototype.hasOwnProperty.call(query, key)) return '';
  const v = query[key];
  return typeof v === 'string' ? v.trim() : '';
}

/** Come rawParam, troncato a MAX_PARAM_LENGTH. */
function param(query: Record<string, unknown>, key: keyof ScuoleFilter): string {
  return rawParam(query, key).slice(0, MAX_PARAM_LENGTH).trim();
}

/**
 * Voci di grado (maiuscole, trimmate, senza duplicati, al massimo MAX_GRADI).
 * Come il legacy, una voce vuota e' sottostringa di ogni grado: l'OR vale
 * sempre, quindi equivale a nessun filtro. Se il valore supera
 * MAX_PARAM_LENGTH si tronca e si scarta l'ultima voce, parziale (il taglio
 * non deve creare una voce vuota, cioe' togliere il filtro).
 */
function parseGradi(raw: string): string[] {
  let grado = raw.toUpperCase();
  if (grado.length > MAX_PARAM_LENGTH) {
    grado = grado.slice(0, MAX_PARAM_LENGTH);
    const cut = grado.lastIndexOf(',');
    grado = cut === -1 ? grado : grado.slice(0, cut);
  }
  grado = grado.trim();
  if (grado === '') return [];
  const items = grado.split(',').map((g) => g.trim());
  if (items.includes('')) return [];
  return [...new Set(items)].slice(0, MAX_GRADI);
}

/** Come (int) di PHP sul prefisso intero; senza cifre iniziali → default. Clamp a [1, 1000]. */
function parseLimit(raw: string): number {
  const m = /^[+-]?\d+/.exec(raw);
  if (m === null) return DEFAULT_LIMIT;
  const n = Number(m[0]);
  return Math.min(MAX_LIMIT, Math.max(1, n));
}

/** Normalizza la query string (Express) in filtri; ignora chiavi ignote e valori non stringa, non lancia mai. */
export function parseScuoleFilter(query: Record<string, unknown>): NormalizedFilter {
  return {
    q: param(query, 'q'),
    provincia: param(query, 'provincia').toUpperCase(),
    regione: param(query, 'regione').toUpperCase(),
    citta: param(query, 'citta').toUpperCase(),
    direttivo: param(query, 'direttivo').toUpperCase() === 'SI',
    istituto: param(query, 'istituto').toUpperCase(),
    gradi: parseGradi(rawParam(query, 'grado')),
    limit: parseLimit(param(query, 'limit')),
  };
}

/** Jolly LIKE come testo: con ESCAPE '\'. */
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

type DbRow = Omit<ScuolaResponse, 'label' | 'value'>;

/**
 * Ricerca sulla versione attiva del dataset scuole. Ogni valore dell'utente
 * e' un parametro bindato; il testo SQL dipende solo da quali filtri sono presenti.
 */
export class ScuoleQueryService {
  constructor(
    private readonly ds: DataSource,
    private readonly versions: DatasetVersionsService,
  ) {}

  /**
   * `null` se il dataset non ha una versione attiva. Una sola query legge
   * puntatore e righe (nessuna finestra tra le due letture); solo se non torna
   * nulla si controlla l'esistenza della versione attiva (503 contro []).
   */
  async search(f: NormalizedFilter): Promise<ScuolaResponse[] | null> {
    const params: unknown[] = [];
    const bind = (v: unknown): string => {
      params.push(v);
      return `$${params.length}`;
    };
    const where = [`version_id = (select version_id from dataset_active where dataset = 'scuole')`];
    if (f.q !== '') {
      const p = bind(`%${escapeLike(f.q)}%`);
      where.push(`(nome_scuola ILIKE ${p} ESCAPE '\\' OR codice_scuola ILIKE ${p} ESCAPE '\\')`);
    }
    if (f.provincia !== '') where.push(`position(${bind(f.provincia)} in provincia) > 0`);
    if (f.regione !== '') where.push(`position(${bind(f.regione)} in regione) > 0`);
    if (f.citta !== '') where.push(`position(${bind(f.citta)} in comune) > 0`);
    if (f.direttivo) where.push(`sede_direttivo = 'SI'`);
    if (f.istituto !== '') where.push(`codice_istituto_riferimento = ${bind(f.istituto)}`);
    if (f.gradi.length > 0) {
      where.push(
        `exists (select 1 from unnest(${bind(f.gradi)}::text[]) g where position(g in upper(grado_istruzione)) > 0)`,
      );
    }
    const limit = bind(f.limit);

    const rows: DbRow[] = await this.ds.query(
      `select codice_scuola, nome_scuola,
              coalesce(codice_istituto_riferimento, '') as codice_istituto_riferimento,
              coalesce(denominazione_istituto, '') as denominazione_istituto,
              coalesce(grado_istruzione, '') as grado_istruzione,
              coalesce(comune, '') as comune,
              coalesce(provincia, '') as provincia,
              coalesce(indirizzo, '') as indirizzo,
              coalesce(email, '') as email,
              coalesce(sede_direttivo, '') as sede_direttivo
         from scuole
        where ${where.join(' and ')}
        order by nome_scuola collate "C", codice_scuola collate "C"
        limit ${limit}::int`,
      params,
    );
    if (rows.length === 0 && (await this.versions.activeVersionId('scuole')) === null) return null;
    return rows.map((r) => ({
      label: `${r.nome_scuola} (${r.codice_scuola})`,
      value: r.codice_scuola,
      codice_scuola: r.codice_scuola,
      nome_scuola: r.nome_scuola,
      codice_istituto_riferimento: r.codice_istituto_riferimento,
      denominazione_istituto: r.denominazione_istituto,
      grado_istruzione: r.grado_istruzione,
      comune: r.comune,
      provincia: r.provincia,
      indirizzo: r.indirizzo,
      email: r.email,
      sede_direttivo: r.sede_direttivo,
    }));
  }
}

/**
 * Risposta HTTP: `null` → 503 `{errore}` no-store; altrimenti 200 con cache
 * solo del browser (private) e Vary su Origin e chiave (spec §5.3).
 */
export function sendScuole(res: Response, rows: ScuolaResponse[] | null): void {
  if (rows === null) {
    writeJsonError(res, 503, 'Dati non disponibili');
    return;
  }
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.vary('Origin');
  res.vary('X-Api-Key');
  res.status(200).json(rows);
}
