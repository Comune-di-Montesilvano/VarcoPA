import { describe, it, expect } from 'vitest';
import { appVersion } from './app-version.js';

describe('appVersion', () => {
  it('APP_VERSION iniettata in build (tag di release)', () => expect(appVersion({ APP_VERSION: ' v0.1.2 ' })).toBe('v0.1.2'));
  it('assente o vuota -> dev', () => {
    expect(appVersion({})).toBe('dev');
    expect(appVersion({ APP_VERSION: '  ' })).toBe('dev');
  });
  it('valore non da versione -> dev (mai testo arbitrario in risposta)', () => expect(appVersion({ APP_VERSION: '<script>' })).toBe('dev'));
});
