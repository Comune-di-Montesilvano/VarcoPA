import { describe, expect, it } from 'vitest';
import { normalizeOrigin, PublicKeyInputError } from './public-keys.service.js';

describe('normalizeOrigin', () => {
  it('"/" finale e spazi attorno (incollati dalla barra del browser) -> origine canonica', () => {
    expect(normalizeOrigin('https://service.comune.montesilvano.pe.it/')).toBe('https://service.comune.montesilvano.pe.it');
    expect(normalizeOrigin('  https://www.comune.example:8443/ ')).toBe('https://www.comune.example:8443');
  });

  it('host in maiuscolo -> minuscolo, come lo serializza il browser', () => {
    expect(normalizeOrigin('https://WWW.Comune.Example')).toBe('https://www.comune.example');
  });

  it('gia\' canonica: invariata', () => {
    expect(normalizeOrigin('https://www.comune.example')).toBe('https://www.comune.example');
  });

  it('path, query, frammento, credenziali, piu\' "/" o schema non http(s) -> errore', () => {
    for (const raw of [
      'https://www.comune.example/form',
      'https://www.comune.example//',
      'https://www.comune.example/?a=1',
      'https://www.comune.example/#x',
      'https://u:p@www.comune.example',
      'ftp://www.comune.example',
      'www.comune.example',
    ]) {
      expect(() => normalizeOrigin(raw), raw).toThrow(PublicKeyInputError);
    }
  });
});
