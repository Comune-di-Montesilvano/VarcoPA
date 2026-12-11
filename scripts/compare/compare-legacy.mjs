#!/usr/bin/env node
// Confronto dal vivo tra scuole.php (legacy) e GET /public/scuole di VarcoPA
// (spec §5.3). Manuale, prima del cutover; Node puro, nessuna dipendenza.
//
//   VARCOPA_API_KEY=... node scripts/compare/compare-legacy.mjs <legacyUrl> <varcopaUrl>
//   node scripts/compare/compare-legacy.mjs <legacyUrl> <varcopaUrl> <apiKey>
//
// La chiave e' meglio passarla da VARCOPA_API_KEY letta senza eco (es.
// `read -rs VARCOPA_API_KEY; export VARCOPA_API_KEY`): come argomento finisce
// nella history della shell e nell'elenco dei processi. L'argomento prevale.
//
// Solo GET di dati pubblici, pausa di 1 s tra le chiamate. X-Api-Key va solo a
// VarcoPA, mai al legacy. Prerequisito: VarcoPA ha importato lo stesso URL MIUR
// del legacy. Output: differenze per query; exit 1 se ce ne sono.
import { pathToFileURL } from 'node:url';

const LIMIT = 1000;

// Filtri abbastanza stretti da restare sotto LIMIT: la differenza voluta
// "VarcoPA ordina poi tronca" non interviene. "PESCARA" e non "PE": la
// sottostringa PE prende anche IMPERIA, LA SPEZIA, PERUGIA, PESARO E URBINO
// (oltre 1000 righe, misurato sul file MIUR 2026/27). Nessun grado MIUR
// contiene "SECONDARIA": si usa "primo grado" (SCUOLA PRIMO GRADO).
export const QUERIES = [
  'provincia=PESCARA',
  'citta=MONTESILVANO',
  'provincia=PESCARA&grado=infanzia,primaria',
  'provincia=PESCARA&direttivo=SI',
  'istituto=PEIC828004', // I.C. Silone, Montesilvano
  'q=alessandrini',
  'regione=ABRUZZO&grado=primo%20grado',
];

export function buildUrl(base, query) {
  return `${base}${base.includes('?') ? '&' : '?'}${query}&limit=${LIMIT}`;
}

const show = (v) => (v === undefined ? '(assente)' : JSON.stringify(v));

function index(list, side, out) {
  const byCode = new Map();
  for (const item of list) {
    const code = item?.codice_scuola;
    if (byCode.has(code)) out.push(`${code}: duplicato nel ${side}`);
    else byCode.set(code, item);
  }
  return byCode;
}

/**
 * Differenze tra la risposta legacy `a` e quella VarcoPA `b`: confronto per
 * codice_scuola (l'ordine non conta), poi campo per campo.
 */
export function diffResults(a, b) {
  const out = [];
  if (!Array.isArray(a)) out.push('legacy: risposta non è un array');
  if (!Array.isArray(b)) out.push('VarcoPA: risposta non è un array');
  if (out.length > 0) return out;

  const left = index(a, 'legacy', out);
  const right = index(b, 'VarcoPA', out);
  const codes = [...new Set([...left.keys(), ...right.keys()])].sort();
  for (const code of codes) {
    const x = left.get(code);
    const y = right.get(code);
    if (y === undefined) {
      out.push(`${code}: mancante in VarcoPA`);
      continue;
    }
    if (x === undefined) {
      out.push(`${code}: in più in VarcoPA`);
      continue;
    }
    const fields = [...new Set([...Object.keys(x), ...Object.keys(y)])];
    for (const f of fields) {
      if (x[f] !== y[f]) out.push(`${code}.${f}: legacy=${show(x[f])} varcopa=${show(y[f])}`);
    }
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, headers) {
  const res = await fetch(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

/** Chiave dall'argomento, altrimenti da VARCOPA_API_KEY; '' se assente. */
export function resolveApiKey(arg, env) {
  return (arg ?? '').trim() || (env.VARCOPA_API_KEY ?? '').trim();
}

const USAGE = [
  'uso: VARCOPA_API_KEY=<chiave> node compare-legacy.mjs <legacyUrl> <varcopaUrl>',
  '     node compare-legacy.mjs <legacyUrl> <varcopaUrl> <apiKey>',
  'Preferire VARCOPA_API_KEY letta senza eco (read -rs): la chiave come argomento',
  'resta nella history della shell e nell\'elenco dei processi.',
].join('\n');

async function main(argv) {
  const [legacyUrl, varcopaUrl, keyArg] = argv;
  const apiKey = resolveApiKey(keyArg, process.env);
  if (!legacyUrl || !varcopaUrl || !apiKey) {
    console.error(USAGE);
    return 2;
  }
  let total = 0;
  let first = true;
  const pause = async () => {
    if (!first) await sleep(1000);
    first = false;
  };
  for (const query of QUERIES) {
    let diffs;
    try {
      await pause();
      const legacy = await fetchJson(buildUrl(legacyUrl, query), { Accept: 'application/json' });
      await pause();
      const varcopa = await fetchJson(buildUrl(varcopaUrl, query), { Accept: 'application/json', 'X-Api-Key': apiKey });
      diffs = diffResults(legacy, varcopa);
      const atLimit = [legacy, varcopa].some((r) => Array.isArray(r) && r.length >= LIMIT);
      if (atLimit) diffs.push(`risultati al limite (${LIMIT}): confronto non significativo, restringere il filtro`);
      console.log(`\n[${query}] legacy=${legacy?.length ?? '?'} varcopa=${varcopa?.length ?? '?'} differenze=${diffs.length}`);
    } catch (err) {
      diffs = [`errore: ${err instanceof Error ? err.message : String(err)}`];
      console.log(`\n[${query}]`);
    }
    for (const d of diffs) console.log(`  - ${d}`);
    total += diffs.length;
  }
  console.log(`\nTotale differenze: ${total}`);
  return total === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
