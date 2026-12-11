import { createHmac } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { hmacSha384, timingSafeEqualStr } from './hmac.js';

const key = Buffer.alloc(48, 3);

describe('hmacSha384', () => {
  it('hmacSha384 produce 48 byte', () => expect(hmacSha384(key, 'a')).toHaveLength(48));
  it('coincide con HMAC-SHA-384 di riferimento', () =>
    expect(hmacSha384(key, 'a').equals(createHmac('sha384', key).update('a', 'utf8').digest())).toBe(true));
  it('dipende dalla chiave e dai dati', () => {
    expect(hmacSha384(key, 'a').equals(hmacSha384(key, 'b'))).toBe(false);
    expect(hmacSha384(key, 'a').equals(hmacSha384(Buffer.alloc(48, 4), 'a'))).toBe(false);
  });
});

describe('timingSafeEqualStr', () => {
  it('stringhe uguali → true', () => expect(timingSafeEqualStr('abc', 'abc')).toBe(true));
  it('stringhe diverse stessa lunghezza → false', () => expect(timingSafeEqualStr('abc', 'abd')).toBe(false));
  it('lunghezze diverse → false senza eccezioni', () => {
    expect(timingSafeEqualStr('abc', 'abcd')).toBe(false);
    expect(timingSafeEqualStr('', 'a')).toBe(false);
  });
  it('stringhe vuote → true', () => expect(timingSafeEqualStr('', '')).toBe(true));
  it('unicode con stessa lunghezza JS ma byte diversi → false', () =>
    expect(timingSafeEqualStr('é', 'e')).toBe(false));
});
