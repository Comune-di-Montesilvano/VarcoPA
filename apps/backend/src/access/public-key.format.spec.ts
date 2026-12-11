import { describe, it, expect } from 'vitest';
import { generatePublicKey, parseApiKey } from './public-key.format.js';

describe('parseApiKey / generatePublicKey', () => {
  it('parse chiave pubblica valida', () => expect(parseApiKey(generatePublicKey().token)?.kind).toBe('public'));

  it('token = vpa1p.<id>.<secret> e ritorna id e segreto', () => {
    const k = generatePublicKey();
    expect(k.token).toBe(`vpa1p.${k.id}.${k.secret}`);
    expect(k.id).toMatch(/^[A-Z2-7]{16}$/);
    expect(k.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(parseApiKey(k.token)).toEqual({ kind: 'public', id: k.id, secret: k.secret });
  });

  it('chiavi generate diverse', () => expect(generatePublicKey().token).not.toBe(generatePublicKey().token));

  it('prefisso vpa1s → kind private', () => {
    const k = generatePublicKey();
    expect(parseApiKey(`vpa1s.${k.id}.${k.secret}`)?.kind).toBe('private');
  });

  it.each([
    '',
    'abc',
    'vpa1p.x',
    'vpa1p.' + 'A'.repeat(16) + '.' + '!'.repeat(43),
    'vpa1x.' + 'A'.repeat(16) + '.' + 'A'.repeat(43),
    'VPA1P.' + 'A'.repeat(16) + '.' + 'A'.repeat(43),
    'vpa1p.' + 'a'.repeat(16) + '.' + 'A'.repeat(43),
    'vpa1p.' + 'A'.repeat(15) + '.' + 'A'.repeat(43),
    'vpa1p.' + 'A'.repeat(16) + '.' + 'A'.repeat(42),
    'vpa1p.' + 'A'.repeat(16) + '.' + 'A'.repeat(44),
    'vpa1p.' + 'A'.repeat(16) + '.' + 'A'.repeat(42) + 'B', // b64url non canonico (bit di coda)
    'vpa1p.' + 'A'.repeat(16) + '.' + 'A'.repeat(43) + '\n',
    ' vpa1p.' + 'A'.repeat(16) + '.' + 'A'.repeat(43),
    'vpa1p.' + 'A'.repeat(16) + '.' + 'A'.repeat(43) + '.x',
  ])('formato invalido %j → null', (s) => expect(parseApiKey(s)).toBeNull());

  it('undefined → null', () => expect(parseApiKey(undefined)).toBeNull());
  it('stringa enorme → null senza regex costose', () => expect(parseApiKey('vpa1p.' + 'A'.repeat(100_000))).toBeNull());
});
