import { describe, it, expect } from 'vitest';
import { decidePublicAccess, preflightAllowed, type AccessDecision } from './access-policy.js';
import { generatePublicKey, parseApiKey, type ParsedKey } from './public-key.format.js';
import type { PublicKeyRecord } from './public-keys.service.js';

const SITE = 'https://www.comune.example';
const gen = generatePublicKey();
const k = parseApiKey(gen.token) as ParsedKey;
const priv: ParsedKey = { ...k, kind: 'private' };
const rec: PublicKeyRecord = { id: k.id, name: 'sito', origins: [SITE], allowServer: false, status: 'active' };

type Input = Parameters<typeof decidePublicAccess>[0];
const decide = (i: Partial<Input> & { mode: Input['mode'] }): AccessDecision =>
  decidePublicAccess({ key: null, record: null, secretOk: false, origin: undefined, ...i });

describe('decidePublicAccess', () => {
  it('enforce: nessuna chiave → 401', () =>
    expect(decide({ mode: 'enforce', key: null })).toMatchObject({ allow: false, status: 401, observe: 'no_key' }));
  it('enforce: header presente ma non parsabile → 401 unknown_key', () =>
    expect(decide({ mode: 'enforce', key: null, keyPresent: true })).toMatchObject({ status: 401, observe: 'unknown_key' }));
  it('enforce: chiave privata sul pubblico → 401 unknown_key', () =>
    expect(decide({ mode: 'enforce', key: priv, record: rec, secretOk: true, origin: SITE })).toMatchObject({
      status: 401,
      observe: 'unknown_key',
    }));
  it('enforce: chiave ignota → 401', () =>
    expect(decide({ mode: 'enforce', key: k, record: null, origin: SITE })).toMatchObject({ status: 401, observe: 'unknown_key', keyId: null }));
  it('enforce: segreto errato → 401, id registrato', () =>
    expect(decide({ mode: 'enforce', key: k, record: rec, secretOk: false, origin: SITE })).toMatchObject({
      status: 401,
      observe: 'unknown_key',
      keyId: k.id,
    }));
  it('enforce: chiave revocata → 401', () =>
    expect(decide({ mode: 'enforce', key: k, record: { ...rec, status: 'revoked' }, secretOk: true, origin: SITE })).toMatchObject({
      status: 401,
      observe: 'unknown_key',
    }));
  it('enforce: origine non ammessa → 403', () =>
    expect(decide({ mode: 'enforce', key: k, record: rec, secretOk: true, origin: 'https://evil.example' })).toMatchObject({
      status: 403,
      observe: 'origin_not_allowed',
      corsOrigin: null,
    }));
  it('enforce: Origin null → 403', () =>
    expect(decide({ mode: 'enforce', key: k, record: rec, secretOk: true, origin: 'null' })).toMatchObject({ status: 403, corsOrigin: null }));
  it('enforce: senza Origin e senza uso server → 403', () =>
    expect(decide({ mode: 'enforce', key: k, record: rec, secretOk: true })).toMatchObject({ status: 403, observe: 'origin_not_allowed' }));
  it('enforce: senza Origin con uso server → ammessa', () =>
    expect(decide({ mode: 'enforce', key: k, record: { ...rec, allowServer: true }, secretOk: true })).toEqual({
      allow: true,
      corsOrigin: null,
      keyId: k.id,
    }));
  it('enforce: chiave e origine ammesse → ammessa con CORS', () =>
    expect(decide({ mode: 'enforce', key: k, record: rec, secretOk: true, origin: SITE })).toEqual({ allow: true, corsOrigin: SITE, keyId: k.id }));
  it('observe: origine non ammessa → servita e osservata', () =>
    expect(decide({ mode: 'observe', key: k, record: rec, secretOk: true, origin: 'https://evil.example' })).toMatchObject({
      allow: true,
      observe: 'origin_not_allowed',
    }));
  it('observe: nessuna chiave → servita e osservata', () =>
    expect(decide({ mode: 'observe', origin: SITE, allOrigins: new Set([SITE]) })).toEqual({
      allow: true,
      observe: 'no_key',
      corsOrigin: SITE,
      keyId: null,
    }));
  it('CORS: origine non ammessa per la chiave ma nell\'unione → header presente sul 403', () =>
    expect(
      decide({ mode: 'enforce', key: k, record: rec, secretOk: true, origin: 'https://altro.example', allOrigins: new Set([SITE, 'https://altro.example']) }),
    ).toMatchObject({ status: 403, corsOrigin: 'https://altro.example' }));
  it('CORS: 401 da origine dell\'unione porta l\'origine', () =>
    expect(decide({ mode: 'enforce', origin: SITE, allOrigins: new Set([SITE]) })).toMatchObject({ status: 401, corsOrigin: SITE }));
});

describe('preflightAllowed', () => {
  const all = new Set([SITE]);
  it('origine nell\'unione → true', () => expect(preflightAllowed(SITE, all)).toBe(true));
  it('origine ignota → false', () => expect(preflightAllowed('https://evil.example', all)).toBe(false));
  it('Origin null → false', () => expect(preflightAllowed('null', new Set(['null']))).toBe(false));
  it('assente → false', () => expect(preflightAllowed(undefined, all)).toBe(false));
  it('confronto esatto (case-sensitive)', () => expect(preflightAllowed(SITE.toUpperCase(), all)).toBe(false));
});
