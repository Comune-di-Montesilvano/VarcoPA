/**
 * Endpoint SPARQL finto per gli spec dell'import MIUR: riconosce la query di
 * scelta del grafo (GROUP BY ?G) e quella delle pagine (LIMIT/OFFSET) e
 * risponde in formato SPARQL JSON, come dati.istruzione.it.
 */

/** Variabile SPARQL → proprieta' miur:* (stesse di miur-sparql.ts). */
const VAR_OF: Record<string, string> = {
  'miur:CODICESCUOLA': 'c',
  'miur:DENOMINAZIONESCUOLA': 'n',
  'miur:CODICEISTITUTORIFERIMENTO': 'ci',
  'miur:DENOMINAZIONEISTITUTORIFERIMENTO': 'di',
  'miur:DESCRIZIONETIPOLOGIAGRADOISTRUZIONESCUOLA': 'g',
  'miur:DESCRIZIONECOMUNE': 'com',
  'miur:PROVINCIA': 'p',
  'miur:REGIONE': 'r',
  'miur:INDIRIZZOSCUOLA': 'i',
  'miur:INDIRIZZOEMAILSCUOLA': 'e',
  'miur:INDICAZIONESEDEDIRETTIVO': 'd',
};

type Binding = Record<string, { type: string; value: string; datatype?: string }>;

export interface FakeGraph {
  name: string;
  anno: string;
  /** Record nella forma del JSON MIUR (`miur:CODICESCUOLA`, ...). */
  records: Record<string, unknown>[];
}

export interface FakeSparqlOptions {
  /** Righe massime per risposta (il MIUR ne restituisce al piu' 1500). */
  cap?: number;
  /** Conteggio dichiarato dalla query di scelta del grafo, se diverso da quello reale. */
  countOverride?: (call: number) => number | undefined;
}

export interface FakeSparql {
  fetch: (url: string) => Promise<Buffer>;
  /** Query ricevute, in ordine. */
  queries: string[];
}

const literal = (v: unknown): { type: string; value: string } => ({ type: 'literal', value: String(v) });

function toBinding(rec: Record<string, unknown>): Binding {
  const b: Binding = {};
  for (const [prop, v] of Object.entries(VAR_OF)) {
    const raw = rec[prop];
    if (typeof raw === 'string' || typeof raw === 'number') b[v] = literal(raw);
  }
  return b;
}

const json = (body: unknown): Buffer => Buffer.from(JSON.stringify(body));

export function fakeSparql(graphs: FakeGraph[], opts: FakeSparqlOptions = {}): FakeSparql {
  const queries: string[] = [];
  let graphCalls = 0;
  const fetch = (url: string): Promise<Buffer> => {
    const q = new URL(url).searchParams.get('query') ?? '';
    queries.push(q);
    if (q.includes('GROUP BY ?G')) {
      const call = graphCalls++;
      return Promise.resolve(
        json({
          head: { vars: ['G', 'anno', 'n'] },
          results: {
            bindings: graphs.map((g) => ({
              G: { type: 'uri', value: g.name },
              anno: { type: 'typed-literal', datatype: 'http://www.w3.org/2001/XMLSchema#double', value: g.anno },
              n: {
                type: 'typed-literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#integer',
                value: String(opts.countOverride?.(call) ?? g.records.filter((r) => r['miur:CODICESCUOLA'] !== undefined).length),
              },
            })),
          },
        }),
      );
    }
    const graphName = /FILTER\(STR\(\?G\) = "([^"]*)"\)/.exec(q)?.[1];
    const limit = Number(/LIMIT (\d+)/.exec(q)?.[1] ?? 'NaN');
    const offset = Number(/OFFSET (\d+)/.exec(q)?.[1] ?? 'NaN');
    const graph = graphs.find((g) => g.name === graphName);
    if (graph === undefined || !Number.isInteger(limit) || !Number.isInteger(offset)) {
      return Promise.reject(new Error(`query inattesa: ${q}`));
    }
    const rows = graph.records
      .filter((r) => r['miur:CODICESCUOLA'] !== undefined)
      .map(toBinding)
      .sort((a, b) => ((a['c']?.value ?? '') < (b['c']?.value ?? '') ? -1 : 1));
    const page = rows.slice(offset, offset + Math.min(limit, opts.cap ?? 1500));
    return Promise.resolve(json({ head: { vars: Object.values(VAR_OF) }, results: { bindings: page } }));
  };
  return { fetch, queries };
}
