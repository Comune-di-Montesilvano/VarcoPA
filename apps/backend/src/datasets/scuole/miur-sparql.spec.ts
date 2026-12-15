import { describe, expect, it } from 'vitest';
import { fakeSparql, type FakeGraph } from '../../common/testing/fake-sparql.js';
import { MiurFormatError } from './miur-normalizer.js';
import { fetchMiurSparqlRecords, isSparqlSource } from './miur-sparql.js';

const ENDPOINT = 'https://dati.istruzione.it/opendata/SCUANAGRAFESTAT/query';

const records = (n: number): Record<string, unknown>[] =>
  Array.from({ length: n }, (_, i) => ({
    'miur:CODICESCUOLA': `RM${String(i).padStart(6, '0')}`,
    'miur:DENOMINAZIONESCUOLA': `SCUOLA ${i}`,
    'miur:PROVINCIA': 'ROMA',
  }));

const graph = (n: number, over: Partial<FakeGraph> = {}): FakeGraph => ({
  name: 'SCUANAGRAFESTAT202627.0',
  anno: '202627',
  records: records(n),
  ...over,
});

describe('isSparqlSource', () => {
  it('un file .json non e\' una sorgente SPARQL', () => {
    expect(isSparqlSource('https://dati.istruzione.it/opendata/x/SCUANAGRAFESTAT2026.json')).toBe(false);
    expect(isSparqlSource('https://dati.istruzione.it/x/FILE.JSON')).toBe(false);
  });

  it('un endpoint (path senza .json) e\' SPARQL, anche con .json nella query string', () => {
    expect(isSparqlSource(ENDPOINT)).toBe(true);
    expect(isSparqlSource(`${ENDPOINT}?x=a.json`)).toBe(true);
  });

  it('URL non valido: non SPARQL (lo rifiuta poi la validazione di egress)', () => {
    expect(isSparqlSource('non un url')).toBe(false);
  });
});

describe('fetchMiurSparqlRecords', () => {
  it('scarica tutte le pagine e restituisce record miur:*', async () => {
    const ep = fakeSparql([graph(2500)]);
    const out = await fetchMiurSparqlRecords(ENDPOINT, ep.fetch);
    expect(out).toHaveLength(2500);
    expect(out[0]).toEqual({ 'miur:CODICESCUOLA': 'RM000000', 'miur:DENOMINAZIONESCUOLA': 'SCUOLA 0', 'miur:PROVINCIA': 'ROMA' });
    // grafo, 3 pagine da 1000, ricontrollo del grafo
    expect(ep.queries).toHaveLength(5);
    expect(ep.queries.filter((q) => q.includes('OFFSET')).map((q) => /OFFSET (\d+)/.exec(q)?.[1])).toEqual(['0', '1000', '2000']);
  });

  it('pagine ordinate per codice e limitate al grafo scelto', async () => {
    const ep = fakeSparql([graph(3)]);
    await fetchMiurSparqlRecords(ENDPOINT, ep.fetch);
    const page = ep.queries.find((q) => q.includes('OFFSET'))!;
    expect(page).toContain('FILTER(STR(?G) = "SCUANAGRAFESTAT202627.0")');
    expect(page).toContain('ORDER BY ?c');
    expect(page).toContain('LIMIT 1000 OFFSET 0');
  });

  it('mantiene path e parametri dell\'endpoint', async () => {
    const urls: string[] = [];
    const ep = fakeSparql([graph(1)]);
    await fetchMiurSparqlRecords(`${ENDPOINT}?ds=X`, (u) => {
      urls.push(u);
      return ep.fetch(u);
    });
    for (const u of urls) {
      const parsed = new URL(u);
      expect(`${parsed.origin}${parsed.pathname}`).toBe(ENDPOINT);
      expect(parsed.searchParams.get('ds')).toBe('X');
    }
  });

  it('piu\' grafi: sceglie l\'anno scolastico piu\' recente', async () => {
    const vecchio = graph(2, { name: 'SCUANAGRAFESTAT202526.0', anno: '202526' });
    const nuovo = graph(3, { name: 'SCUANAGRAFESTAT202627.0', anno: '202627' });
    const ep = fakeSparql([nuovo, vecchio]);
    expect(await fetchMiurSparqlRecords(ENDPOINT, ep.fetch)).toHaveLength(3);
  });

  it('due grafi con lo stesso anno: errore di formato', async () => {
    const ep = fakeSparql([graph(2), graph(2, { name: 'ALTRO' })]);
    await expect(fetchMiurSparqlRecords(ENDPOINT, ep.fetch)).rejects.toBeInstanceOf(MiurFormatError);
  });

  it('nessun grafo: nessun record', async () => {
    const ep = fakeSparql([]);
    expect(await fetchMiurSparqlRecords(ENDPOINT, ep.fetch)).toEqual([]);
  });

  it('nome del grafo con caratteri non ammessi: errore di formato, nessuna pagina richiesta', async () => {
    const ep = fakeSparql([graph(2, { name: 'G") } } #' })]);
    await expect(fetchMiurSparqlRecords(ENDPOINT, ep.fetch)).rejects.toBeInstanceOf(MiurFormatError);
    expect(ep.queries.some((q) => q.includes('OFFSET'))).toBe(false);
  });

  it('righe ricevute diverse dal conteggio: errore di formato', async () => {
    const ep = fakeSparql([graph(5)], { countOverride: () => 7 });
    await expect(fetchMiurSparqlRecords(ENDPOINT, ep.fetch)).rejects.toThrow(/incompleto/);
  });

  it('il server tronca le pagine sotto il LIMIT: errore di formato', async () => {
    const ep = fakeSparql([graph(2500)], { cap: 500 });
    await expect(fetchMiurSparqlRecords(ENDPOINT, ep.fetch)).rejects.toBeInstanceOf(MiurFormatError);
  });

  it('dataset ricaricato durante l\'import (conteggio finale diverso): errore di formato', async () => {
    const ep = fakeSparql([graph(5)], { countOverride: (call) => (call === 0 ? undefined : 6) });
    await expect(fetchMiurSparqlRecords(ENDPOINT, ep.fetch)).rejects.toThrow(/cambiato/);
  });

  it('risposta non JSON: errore di formato senza il body remoto', async () => {
    const err = await fetchMiurSparqlRecords(ENDPOINT, () => Promise.resolve(Buffer.from('<html>segreto</html>'))).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(MiurFormatError);
    expect((err as Error).message).not.toContain('segreto');
  });

  it('JSON senza results.bindings: errore di formato', async () => {
    await expect(fetchMiurSparqlRecords(ENDPOINT, () => Promise.resolve(Buffer.from('{"head":{}}')))).rejects.toBeInstanceOf(
      MiurFormatError,
    );
  });

  it('valori non letterali (uri, bnode) ignorati', async () => {
    const page = {
      head: { vars: ['c', 'n', 'p'] },
      results: {
        bindings: [
          {
            c: { type: 'literal', value: 'RM000001' },
            n: { type: 'uri', value: 'http://x/y' },
            p: { type: 'bnode', value: 'b0' },
          },
        ],
      },
    };
    const graphInfo = {
      head: { vars: ['G', 'anno', 'n'] },
      results: {
        bindings: [
          {
            G: { type: 'uri', value: 'G1' },
            anno: { type: 'typed-literal', value: '202627' },
            n: { type: 'typed-literal', value: '1' },
          },
        ],
      },
    };
    const fetch = (u: string) =>
      Promise.resolve(Buffer.from(JSON.stringify(new URL(u).searchParams.get('query')!.includes('GROUP BY') ? graphInfo : page)));
    expect(await fetchMiurSparqlRecords(ENDPOINT, fetch)).toEqual([{ 'miur:CODICESCUOLA': 'RM000001' }]);
  });

  it('gli errori di download si propagano invariati', async () => {
    const boom = new Error('rete');
    await expect(fetchMiurSparqlRecords(ENDPOINT, () => Promise.reject(boom))).rejects.toBe(boom);
  });
});
