import { MiurFormatError } from './miur-normalizer.js';

/**
 * Lettura dell'anagrafe scuole dall'endpoint SPARQL del MIUR
 * (https://dati.istruzione.it/opendata/SCUANAGRAFESTAT/query).
 *
 * L'endpoint restituisce al piu' 1500 righe per query: si legge a pagine
 * ordinate per codice scuola dentro un solo grafo (l'anno scolastico piu'
 * recente). Il risultato e' accettato solo se completo: righe ricevute pari
 * al conteggio iniziale e conteggio invariato a fine lettura (un dataset
 * ricaricato a meta' import mescolerebbe le pagine).
 *
 * I record escono nella forma del JSON MIUR (`miur:CODICESCUOLA`, ...) e
 * passano dallo stesso normalizer dell'import da file.
 */

/** Righe per pagina: sotto il limite del server (1500). */
export const SPARQL_PAGE_SIZE = 1000;

const PREFIX = 'PREFIX m: <http://www.miur.it/ns/miur#>';

/** Variabile SPARQL → proprieta' del JSON MIUR. */
const FIELDS: readonly (readonly [string, string])[] = [
  ['c', 'CODICESCUOLA'],
  ['n', 'DENOMINAZIONESCUOLA'],
  ['ci', 'CODICEISTITUTORIFERIMENTO'],
  ['di', 'DENOMINAZIONEISTITUTORIFERIMENTO'],
  ['g', 'DESCRIZIONETIPOLOGIAGRADOISTRUZIONESCUOLA'],
  ['com', 'DESCRIZIONECOMUNE'],
  ['p', 'PROVINCIA'],
  ['r', 'REGIONE'],
  ['i', 'INDIRIZZOSCUOLA'],
  ['e', 'INDIRIZZOEMAILSCUOLA'],
  ['d', 'INDICAZIONESEDEDIRETTIVO'],
];

/**
 * Nome di grafo ammesso nel testo della query (oggi `SCUANAGRAFESTAT202627.0`).
 * Il nome arriva dal server remoto: niente escape, solo una whitelist stretta.
 */
const GRAPH_NAME = /^[A-Za-z0-9._:/#-]{1,200}$/;

/** Una pagina oltre il necessario basta a scoprire un server che ignora LIMIT/OFFSET. */
const EXTRA_PAGES = 1;

const GRAPHS_QUERY = `${PREFIX} SELECT ?G (MAX(?a) AS ?anno) (COUNT(?c) AS ?n) WHERE { GRAPH ?G { ?s m:CODICESCUOLA ?c . OPTIONAL { ?s m:ANNOSCOLASTICO ?a } } } GROUP BY ?G`;

/** true se la sorgente e' un endpoint SPARQL: ogni URL il cui path non termina in `.json`. */
export function isSparqlSource(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return !parsed.pathname.toLowerCase().endsWith('.json');
}

function pageQuery(graph: string, offset: number): string {
  const optional = FIELDS.slice(1)
    .map(([v, p]) => `OPTIONAL { ?s m:${p} ?${v} }`)
    .join(' ');
  return (
    `${PREFIX} SELECT ${FIELDS.map(([v]) => `?${v}`).join(' ')} WHERE { GRAPH ?G { ?s m:CODICESCUOLA ?c . ${optional} } ` +
    `FILTER(STR(?G) = "${graph}") } ORDER BY ?c LIMIT ${SPARQL_PAGE_SIZE} OFFSET ${offset}`
  );
}

function queryUrl(endpoint: string, query: string): string {
  const u = new URL(endpoint);
  u.searchParams.set('query', query);
  return u.toString();
}

type Term = { type?: unknown; value?: unknown };
type Binding = Record<string, Term | undefined>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `results.bindings` di una risposta SPARQL JSON; il body non finisce mai nei messaggi. */
function bindings(body: Buffer): Binding[] {
  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    throw new MiurFormatError('risposta SPARQL non valida: JSON atteso');
  }
  const results = isObject(json) ? json['results'] : undefined;
  const list = isObject(results) ? results['bindings'] : undefined;
  if (!Array.isArray(list) || !list.every(isObject)) {
    throw new MiurFormatError('risposta SPARQL non valida: results.bindings mancante');
  }
  return list as Binding[];
}

/** Valore di un letterale (semplice o tipizzato); uri, bnode e assenti → undefined. */
function literal(t: Term | undefined): string | undefined {
  if (t === undefined || (t.type !== 'literal' && t.type !== 'typed-literal')) return undefined;
  return typeof t.value === 'string' ? t.value : undefined;
}

interface GraphInfo {
  name: string;
  count: number;
}

/** Grafo dell'anno scolastico piu' recente, con il numero di scuole; null se l'endpoint e' vuoto. */
async function latestGraph(endpoint: string, fetch: (url: string) => Promise<Buffer>): Promise<GraphInfo | null> {
  const graphs = bindings(await fetch(queryUrl(endpoint, GRAPHS_QUERY))).map((b) => ({
    name: typeof b['G']?.value === 'string' ? b['G'].value : '',
    anno: Number(literal(b['anno'])),
    count: Number(literal(b['n'])),
  }));
  if (graphs.length === 0) return null;
  const anni = graphs.map((g) => (Number.isFinite(g.anno) ? g.anno : -Infinity));
  const max = Math.max(...anni);
  const latest = graphs.filter((_, i) => anni[i] === max);
  if (latest.length !== 1) throw new MiurFormatError('risposta SPARQL ambigua: piu\' grafi per lo stesso anno scolastico');
  const [g] = latest as [(typeof graphs)[number]];
  if (!GRAPH_NAME.test(g.name)) throw new MiurFormatError('risposta SPARQL non valida: nome del grafo non ammesso');
  if (!Number.isSafeInteger(g.count) || g.count < 0) throw new MiurFormatError('risposta SPARQL non valida: conteggio');
  return { name: g.name, count: g.count };
}

/**
 * Tutti i record dell'anno scolastico piu' recente, nella forma del JSON MIUR.
 * Gli errori di `fetch` (EgressError) si propagano invariati; ogni anomalia
 * della risposta e' MiurFormatError.
 */
export async function fetchMiurSparqlRecords(
  endpoint: string,
  fetch: (url: string) => Promise<Buffer>,
): Promise<Record<string, string>[]> {
  const graph = await latestGraph(endpoint, fetch);
  if (graph === null) return [];

  const records: Record<string, string>[] = [];
  const maxPages = Math.ceil(graph.count / SPARQL_PAGE_SIZE) + EXTRA_PAGES;
  for (let page = 0; page < maxPages; page++) {
    const rows = bindings(await fetch(queryUrl(endpoint, pageQuery(graph.name, page * SPARQL_PAGE_SIZE))));
    for (const b of rows) {
      const rec: Record<string, string> = {};
      for (const [v, p] of FIELDS) {
        const value = literal(b[v]);
        if (value !== undefined) rec[`miur:${p}`] = value;
      }
      records.push(rec);
    }
    if (rows.length < SPARQL_PAGE_SIZE) break;
  }
  if (records.length !== graph.count) {
    throw new MiurFormatError(`risultato SPARQL incompleto: ${records.length} righe su ${graph.count}`);
  }

  const after = await latestGraph(endpoint, fetch);
  if (after?.name !== graph.name || after.count !== graph.count) {
    throw new MiurFormatError('dataset SPARQL cambiato durante l\'import');
  }
  return records;
}
