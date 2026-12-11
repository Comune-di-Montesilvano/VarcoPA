import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { extractMiurRecords, MiurFormatError, normalizeMiurScuola } from './miur-normalizer.js';

const fixture: unknown = JSON.parse(
  readFileSync(new URL('../../common/testing/fixtures/miur-scuole.sample.json', import.meta.url), 'utf8'),
);

const rec = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  'miur:CODICESCUOLA': 'PEEE000001',
  'miur:DENOMINAZIONESCUOLA': 'Scuola Test',
  ...over,
});

describe('extractMiurRecords', () => {
  it('estrae da @graph, data e array', () => {
    for (const j of [{ '@graph': [1] }, { data: [1] }, [1]]) expect(extractMiurRecords(j)).toEqual([1]);
  });

  it('forma sconosciuta -> MiurFormatError', () => {
    expect(() => extractMiurRecords({ foo: 1 })).toThrow(MiurFormatError);
    expect(() => extractMiurRecords(null)).toThrow(MiurFormatError);
    expect(() => extractMiurRecords('x')).toThrow(MiurFormatError);
  });
});

describe('normalizeMiurScuola', () => {
  it('record senza codice o nome -> null', () => {
    expect(normalizeMiurScuola({ 'miur:DENOMINAZIONESCUOLA': 'X' })).toBeNull();
    expect(normalizeMiurScuola({ 'miur:CODICESCUOLA': 'X' })).toBeNull();
    expect(normalizeMiurScuola('non un oggetto')).toBeNull();
    expect(normalizeMiurScuola(null)).toBeNull();
    expect(normalizeMiurScuola([])).toBeNull();
  });

  it('rimuove backslash e spazi', () => {
    expect(normalizeMiurScuola(rec({ 'miur:DENOMINAZIONESCUOLA': ' A\\B ' }))!.nome_scuola).toBe('AB');
  });

  it('valore non scalare -> stringa vuota', () => {
    expect(normalizeMiurScuola(rec({ 'miur:INDIRIZZOEMAILSCUOLA': { x: 1 } }))!.email).toBe('');
    expect(normalizeMiurScuola(rec({ 'miur:INDIRIZZOEMAILSCUOLA': ['a'] }))!.email).toBe('');
    expect(normalizeMiurScuola(rec({ 'miur:INDIRIZZOEMAILSCUOLA': null }))!.email).toBe('');
  });

  it('scalari non stringa convertiti in stringa', () => {
    expect(normalizeMiurScuola(rec({ 'miur:INDIRIZZOSCUOLA': 12 }))!.indirizzo).toBe('12');
  });

  it('booleani come PHP: true -> "1", false -> ""', () => {
    expect(normalizeMiurScuola(rec({ 'miur:INDIRIZZOSCUOLA': true }))!.indirizzo).toBe('1');
    expect(normalizeMiurScuola(rec({ 'miur:INDIRIZZOSCUOLA': false }))!.indirizzo).toBe('');
  });

  it('maiuscolo Unicode (scelta voluta)', () => {
    expect(normalizeMiurScuola(rec({ 'miur:DESCRIZIONECOMUNE': 'Pescara à' }))!.comune).toBe('PESCARA À');
  });

  it('comune in maiuscolo, grado conservato', () => {
    const r = normalizeMiurScuola(
      rec({ 'miur:DESCRIZIONECOMUNE': 'Montesilvano', 'miur:DESCRIZIONETIPOLOGIAGRADOISTRUZIONESCUOLA': 'Scuola Primaria' }),
    )!;
    expect(r.comune).toBe('MONTESILVANO');
    expect(r.grado_istruzione).toBe('Scuola Primaria');
  });

  it('mappa tutti i campi, con maiuscolo dove previsto', () => {
    const r = normalizeMiurScuola(
      rec({
        'miur:CODICEISTITUTORIFERIMENTO': 'peic00100a',
        'miur:DENOMINAZIONEISTITUTORIFERIMENTO': 'I.C. Uno',
        'miur:PROVINCIA': 'pescara',
        'miur:REGIONE': 'abruzzo',
        'miur:INDIRIZZOSCUOLA': 'Via Roma 1',
        'miur:INDIRIZZOEMAILSCUOLA': 'a@istruzione.it',
        'miur:INDICAZIONESEDEDIRETTIVO': 'si',
      }),
    );
    expect(r).toEqual({
      codice_scuola: 'PEEE000001',
      nome_scuola: 'Scuola Test',
      codice_istituto_riferimento: 'PEIC00100A',
      denominazione_istituto: 'I.C. Uno',
      grado_istruzione: '',
      comune: '',
      provincia: 'PESCARA',
      regione: 'ABRUZZO',
      indirizzo: 'Via Roma 1',
      email: 'a@istruzione.it',
      sede_direttivo: 'SI',
    });
  });

  it('fixture: 24 righe valide su 25', () => {
    const records = extractMiurRecords(fixture);
    expect(records).toHaveLength(25);
    const rows = records.map(normalizeMiurScuola).filter((r) => r !== null);
    expect(rows).toHaveLength(24);
    expect(rows.some((r) => r.nome_scuola.includes('\\'))).toBe(false);
    expect(rows.filter((r) => r.sede_direttivo === 'SI').length).toBeGreaterThanOrEqual(2);
    expect(new Set(rows.map((r) => r.grado_istruzione)).size).toBeGreaterThanOrEqual(2);
  });
});
