export interface ScuolaRow {
  codice_scuola: string;
  nome_scuola: string;
  codice_istituto_riferimento: string;
  denominazione_istituto: string;
  grado_istruzione: string;
  comune: string;
  provincia: string;
  regione: string;
  indirizzo: string;
  email: string;
  sede_direttivo: string;
}

export class MiurFormatError extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Estrae l'elenco dei record da `@graph`, `data` o da un array in radice. */
export function extractMiurRecords(json: unknown): unknown[] {
  if (Array.isArray(json)) return json;
  if (isRecord(json)) {
    if (Array.isArray(json['@graph'])) return json['@graph'];
    if (Array.isArray(json['data'])) return json['data'];
  }
  throw new MiurFormatError('Formato MIUR non riconosciuto: atteso @graph, data o array');
}

// Equivalente di `pulisciTesto` del legacy: non scalare -> '', trim, rimozione dei backslash.
function clean(value: unknown): string {
  // Divergenze volute da PHP: toUpperCase() (Unicode completo, vs strtoupper byte/ASCII) e trim()
  // (spazi Unicode, vs trim PHP) non sono identici al legacy.
  if (typeof value === 'boolean') return value ? '1' : ''; // PHP: (string)true === '1', (string)false === ''
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).trim().replaceAll('\\', '');
}

/** Normalizza un record MIUR; `null` se mancano codice o nome scuola. */
export function normalizeMiurScuola(raw: unknown): ScuolaRow | null {
  if (!isRecord(raw)) return null;
  const codice = clean(raw['miur:CODICESCUOLA']);
  const nome = clean(raw['miur:DENOMINAZIONESCUOLA']);
  if (codice === '' || nome === '') return null;
  return {
    codice_scuola: codice,
    nome_scuola: nome,
    codice_istituto_riferimento: clean(raw['miur:CODICEISTITUTORIFERIMENTO']).toUpperCase(),
    denominazione_istituto: clean(raw['miur:DENOMINAZIONEISTITUTORIFERIMENTO']),
    grado_istruzione: clean(raw['miur:DESCRIZIONETIPOLOGIAGRADOISTRUZIONESCUOLA']),
    comune: clean(raw['miur:DESCRIZIONECOMUNE']).toUpperCase(),
    provincia: clean(raw['miur:PROVINCIA']).toUpperCase(),
    regione: clean(raw['miur:REGIONE']).toUpperCase(),
    indirizzo: clean(raw['miur:INDIRIZZOSCUOLA']),
    email: clean(raw['miur:INDIRIZZOEMAILSCUOLA']),
    sede_direttivo: clean(raw['miur:INDICAZIONESEDEDIRETTIVO']).toUpperCase(),
  };
}
