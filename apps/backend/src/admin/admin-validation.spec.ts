import { describe, expect, it } from 'vitest';
import { AdminInputError, adminKeyOrigin, validateImportCron } from './admin-validation.js';

describe('validateImportCron', () => {
  it.each(['0 3 * * *', '55 3,4 * * *', '*/15 * * * *', '0,30 * * * *', '45 23 * * 0', '0 */2 * * 1-5', '10 3 1 * *'])('accetta %s', (c) => {
    expect(validateImportCron(c)).toBe(c);
  });

  it('normalizza gli spazi', () => expect(validateImportCron('  0  3 * * * ')).toBe('0 3 * * *'));

  it.each([
    ['* * * * *', 'ogni minuto'],
    ['*/5 3 * * *', '5 minuti'],
    ['0,10 3 * * *', '10 minuti'],
    ['0,55 3,4 * * *', 'fine ora → ora successiva (5 min)'],
    ['0,55 0,23 * * *', 'mezzanotte (5 min)'],
    ['0 0 3 * * *', 'campo secondi'],
    ['@daily', 'alias'],
    ['bad', 'non valido'],
    ['0 3 31 2 *', 'data impossibile'],
    ['', 'vuoto'],
    ['0 3 * * * *'.repeat(30), 'troppo lungo'],
  ])('rifiuta %s (%s)', (c) => {
    expect(() => validateImportCron(c)).toThrow(AdminInputError);
  });

  it('rifiuta non stringhe', () => expect(() => validateImportCron(5 as unknown as string)).toThrow(AdminInputError));
});

describe('adminKeyOrigin', () => {
  it.each(['https://www.comune.example', 'https://x.example:8443'])('accetta %s', (o) => {
    expect(adminKeyOrigin(o, 'production')).toBe(o);
  });

  it.each(['https://www.comune.example/', 'https://WWW.comune.example', ' https://www.comune.example '])(
    'normalizza %s (incollato dalla barra del browser)',
    (o) => expect(adminKeyOrigin(o, 'production')).toBe('https://www.comune.example'),
  );

  it('http://localhost:<porta> solo fuori da production', () => {
    expect(adminKeyOrigin('http://localhost:5173', 'development')).toBe('http://localhost:5173');
    expect(() => adminKeyOrigin('http://localhost:5173', 'production')).toThrow(AdminInputError);
  });

  it.each([
    'javascript:alert(1)',
    'http://www.comune.example',
    'http://localhost',
    'http://127.0.0.1:5173',
    'https://www.comune.example/path',
    'https://www.comune.example?x=1',
    'https://www.comune.example#f',
    'https://user@www.comune.example',
    'https://www.comune.example:443',
    'null',
    '',
    'ftp://x.example',
  ])('rifiuta %s', (o) => {
    expect(() => adminKeyOrigin(o, 'development')).toThrow(AdminInputError);
  });
});
