import { describe, it, expect } from 'vitest';
import { parseScuoleFilter } from './scuole.query.js';

describe('parseScuoleFilter', () => {
  it('default: nessun filtro, limit 200', () => {
    expect(parseScuoleFilter({})).toEqual({
      q: '',
      provincia: '',
      regione: '',
      citta: '',
      direttivo: false,
      istituto: '',
      gradi: [],
      limit: 200,
    });
  });

  it('limit: intero, minimo 1, massimo 1000, non numerico → 200', () => {
    expect(parseScuoleFilter({ limit: '5000' }).limit).toBe(1000);
    expect(parseScuoleFilter({ limit: 'abc' }).limit).toBe(200);
    expect(parseScuoleFilter({ limit: '' }).limit).toBe(200);
    expect(parseScuoleFilter({ limit: '0' }).limit).toBe(1);
    expect(parseScuoleFilter({ limit: '-7' }).limit).toBe(1);
    expect(parseScuoleFilter({ limit: ' 15 ' }).limit).toBe(15);
    // Come (int) di PHP: prefisso intero.
    expect(parseScuoleFilter({ limit: '12.9' }).limit).toBe(12);
    expect(parseScuoleFilter({ limit: '99999999999999999999999' }).limit).toBe(1000);
  });

  it('provincia/regione/citta/istituto: trim e maiuscolo', () => {
    const f = parseScuoleFilter({ provincia: ' pe ', regione: 'abruzzo', citta: 'silvan', istituto: ' peic828004 ' });
    expect(f).toMatchObject({ provincia: 'PE', regione: 'ABRUZZO', citta: 'SILVAN', istituto: 'PEIC828004' });
  });

  it('q: solo trim (il confronto e\' case-insensitive in SQL)', () => {
    expect(parseScuoleFilter({ q: '  Montesilvano ' }).q).toBe('Montesilvano');
  });

  it('direttivo: solo "SI" (case-insensitive) attiva il filtro', () => {
    expect(parseScuoleFilter({ direttivo: 'si' }).direttivo).toBe(true);
    expect(parseScuoleFilter({ direttivo: ' SI ' }).direttivo).toBe(true);
    expect(parseScuoleFilter({ direttivo: 'NO' }).direttivo).toBe(false);
    expect(parseScuoleFilter({ direttivo: 'true' }).direttivo).toBe(false);
  });

  it('grado: split su virgola, trim e maiuscolo di ogni voce', () => {
    expect(parseScuoleFilter({ grado: 'infanzia, primaria' }).gradi).toEqual(['INFANZIA', 'PRIMARIA']);
    expect(parseScuoleFilter({ grado: '   ' }).gradi).toEqual([]);
  });

  it('grado con una voce vuota: come il legacy, nessun filtro (la voce vuota e\' sottostringa di tutto)', () => {
    expect(parseScuoleFilter({ grado: 'infanzia,' }).gradi).toEqual([]);
    expect(parseScuoleFilter({ grado: 'infanzia, ,primaria' }).gradi).toEqual([]);
    expect(parseScuoleFilter({ grado: ',,,,,,,,,,,,,,,,,,,,,,,,,,,,,,' }).gradi).toEqual([]);
  });

  it('grado: al massimo 20 voci, duplicati rimossi, le altre scartate senza errore', () => {
    const many = Array.from({ length: 8000 }, (_, i) => `g${i}`).join(',');
    expect(parseScuoleFilter({ grado: many }).gradi.length).toBeLessThanOrEqual(20);
    const items = Array.from({ length: 30 }, (_, i) => `x${i}`).join(',');
    expect(parseScuoleFilter({ grado: items }).gradi).toEqual(Array.from({ length: 20 }, (_, i) => `X${i}`));
    // Il troncamento a 200 caratteri scarta la voce parziale e non crea una voce vuota (= nessun filtro).
    expect(parseScuoleFilter({ grado: 'Z,'.repeat(5000) + 'Z' }).gradi).toEqual(['Z']);
    expect(parseScuoleFilter({ grado: 'infanzia,' + 'x'.repeat(300) }).gradi).toEqual(['INFANZIA']);
    expect(parseScuoleFilter({ grado: 'infanzia,INFANZIA, infanzia' }).gradi).toEqual(['INFANZIA']);
  });

  it('ogni parametro stringa troncato a 200 caratteri', () => {
    const long = 'a'.repeat(5000);
    const f = parseScuoleFilter({ q: long, provincia: long, regione: long, citta: long, istituto: long, grado: long, limit: '7' + '0'.repeat(5000) });
    expect(f.q).toHaveLength(200);
    expect(f.provincia).toHaveLength(200);
    expect(f.regione).toHaveLength(200);
    expect(f.citta).toHaveLength(200);
    expect(f.istituto).toHaveLength(200);
    expect(f.gradi).toEqual(['A'.repeat(200)]);
    expect(f.limit).toBe(1000);
    expect(parseScuoleFilter({ q: `  ${'b'.repeat(300)}  ` }).q).toBe('b'.repeat(200));
  });

  it('ignora chiavi ignote e valori non stringa, non lancia mai', () => {
    expect(parseScuoleFilter({ skip: '0', sort: 'x', select: 'y', limit: '100' })).toEqual({
      ...parseScuoleFilter({}),
      limit: 100,
    });
    expect(parseScuoleFilter({ q: ['a', 'b'], provincia: { x: 1 }, limit: 5, grado: null })).toEqual(parseScuoleFilter({}));
    const proto = Object.create({ q: 'ereditato' }) as Record<string, unknown>;
    expect(parseScuoleFilter(proto).q).toBe('');
    expect(parseScuoleFilter(Object.create(null) as Record<string, unknown>).limit).toBe(200);
  });
});
