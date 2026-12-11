import { describe, it, expect } from 'vitest';
import { DecryptError, SecretBox, type SecretContext } from './secret-box.js';

const keys = new Map<string, Buffer>([
  ['k0', Buffer.alloc(32, 1)],
  ['k1', Buffer.alloc(32, 2)],
]);
const box = new SecretBox(keys, 'k1');
const ctx: SecretContext = { table: 'settings', recordId: '42', field: 'value' };

const flipByteInCt = (value: string, index: number): string => {
  const [v, kid, nonce, ct] = value.split(':') as [string, string, string, string];
  const buf = Buffer.from(ct, 'base64url');
  buf[index] = (buf[index] ?? 0) ^ 0x01;
  return `${v}:${kid}:${nonce}:${buf.toString('base64url')}`;
};

describe('SecretBox', () => {
  it('round trip', () => expect(box.decrypt(box.encrypt('s3cret', ctx), ctx)).toBe('s3cret'));
  it('round trip con stringa vuota e unicode', () => {
    expect(box.decrypt(box.encrypt('', ctx), ctx)).toBe('');
    expect(box.decrypt(box.encrypt('àèì 🔐', ctx), ctx)).toBe('àèì 🔐');
  });
  it('formato v1:kid:nonce:ct', () =>
    expect(box.encrypt('x', ctx)).toMatch(/^v1:k1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]+$/));
  it('nonce casuale: due cifrature dello stesso testo differiscono', () =>
    expect(box.encrypt('x', ctx)).not.toBe(box.encrypt('x', ctx)));
  it('ciphertext spostato su altra riga non decifra', () =>
    expect(() => box.decrypt(box.encrypt('x', ctx), { ...ctx, recordId: 'other' })).toThrow(DecryptError));
  it('ciphertext spostato su altra tabella o campo non decifra', () => {
    const v = box.encrypt('x', ctx);
    expect(() => box.decrypt(v, { ...ctx, table: 'other' })).toThrow(DecryptError);
    expect(() => box.decrypt(v, { ...ctx, field: 'other' })).toThrow(DecryptError);
  });
  it('AAD non ambigua: separatori nei campi di contesto non collidono', () => {
    const v = box.encrypt('x', { table: 'a|b', recordId: 'c', field: 'd' });
    expect(() => box.decrypt(v, { table: 'a', recordId: 'b|c', field: 'd' })).toThrow(DecryptError);
  });
  it('kid sconosciuto → DecryptError', () => expect(() => box.decrypt('v1:zz:AAAA:BBBB', ctx)).toThrow(DecryptError));
  it('tag manomesso (ultimo byte) → DecryptError', () => {
    // Deterministico: si inverte un bit dell'ultimo byte del tag, mai un valore fisso
    // che puo' coincidere con quello originale.
    const v = box.encrypt('x', ctx);
    const sealedBytes = Buffer.from(v.split(':')[3] as string, 'base64url').length;
    const tampered = flipByteInCt(v, sealedBytes - 1);
    expect(tampered).not.toBe(v);
    expect(() => box.decrypt(tampered, ctx)).toThrow(DecryptError);
  });
  it('byte di tag o ciphertext manomesso → DecryptError (deterministico)', () => {
    const v = box.encrypt('x', ctx);
    expect(() => box.decrypt(flipByteInCt(v, 0), ctx)).toThrow(DecryptError);
    expect(() => box.decrypt(flipByteInCt(v, 16), ctx)).toThrow(DecryptError);
  });
  it('kid riscritto su altra chiave nota → DecryptError', () => {
    const v = box.encrypt('x', ctx);
    expect(() => box.decrypt(v.replace(/^v1:k1:/, 'v1:k0:'), ctx)).toThrow(DecryptError);
  });
  it('decifra valori scritti con chiave precedente e segnala rotazione', () => {
    const old = new SecretBox(keys, 'k0').encrypt('x', ctx);
    expect(box.decrypt(old, ctx)).toBe('x');
    expect(box.needsRotation(old)).toBe(true);
    expect(box.needsRotation(box.encrypt('x', ctx))).toBe(false);
  });
  it('chiave master diversa con stesso kid non decifra', () => {
    const other = new SecretBox(new Map([['k1', Buffer.alloc(32, 9)]]), 'k1');
    expect(() => other.decrypt(box.encrypt('x', ctx), ctx)).toThrow(DecryptError);
  });

  describe('input malformato → DecryptError, mai crash generico', () => {
    const v = box.encrypt('x', ctx);
    const [, , nonce, ct] = v.split(':') as [string, string, string, string];
    const cases: Array<[string, string]> = [
      ['stringa vuota', ''],
      ['troppi pochi segmenti', 'v1:k1:abc'],
      ['troppi segmenti', `${v}:extra`],
      ['versione errata', `v2:k1:${nonce}:${ct}`],
      ['nonce non base64url', `v1:k1:${nonce.slice(0, -1)}+:${ct}`],
      ['nonce di lunghezza errata', `v1:k1:${nonce}AAAA:${ct}`],
      ['ciphertext non base64url', `v1:k1:${nonce}:${ct}=`],
      ['ciphertext più corto del tag', `v1:k1:${nonce}:AAAA`],
      ['ciphertext vuoto', `v1:k1:${nonce}:`],
    ];
    it.each(cases)('%s', (_name, value) => expect(() => box.decrypt(value, ctx)).toThrow(DecryptError));
    it('needsRotation su valore malformato → DecryptError', () =>
      expect(() => box.needsRotation('garbage')).toThrow(DecryptError));
  });

  it('il messaggio di DecryptError non espone plaintext, chiave o ciphertext', () => {
    const v = box.encrypt('top-secret-plaintext', ctx);
    let err: unknown;
    try {
      box.decrypt(v, { ...ctx, recordId: 'other' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DecryptError);
    const msg = (err as Error).message + String((err as Error).stack);
    const [, , nonce, ct] = v.split(':') as [string, string, string, string];
    expect(msg).not.toContain('top-secret-plaintext');
    expect(msg).not.toContain(ct);
    expect(msg).not.toContain(nonce);
    expect(msg).not.toContain(v);
    expect(msg).not.toContain(Buffer.alloc(32, 2).toString('base64'));
  });

  describe('costruttore', () => {
    it('rifiuta activeKid assente dal keyring', () => expect(() => new SecretBox(keys, 'nope')).toThrow());
    it('rifiuta chiavi non da 32 byte', () =>
      expect(() => new SecretBox(new Map([['k1', Buffer.alloc(16)]]), 'k1')).toThrow());
    it('rifiuta kid con caratteri riservati', () =>
      expect(() => new SecretBox(new Map([['k:1', Buffer.alloc(32)]]), 'k:1')).toThrow());
  });
});
