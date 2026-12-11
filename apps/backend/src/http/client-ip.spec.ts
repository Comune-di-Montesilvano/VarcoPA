import { describe, it, expect } from 'vitest';
import { cidrBlockList, InvalidCidrError, resolveClientIp, truncateIp } from './client-ip.js';

describe('resolveClientIp', () => {
  it('peer non fidato: XFF ignorato', () =>
    expect(resolveClientIp('203.0.113.9', '1.2.3.4', ['10.0.0.0/8'])).toBe('203.0.113.9'));
  it('peer fidato: primo non fidato da destra', () =>
    expect(resolveClientIp('10.0.0.2', '6.6.6.6, 198.51.100.7, 10.0.0.5', ['10.0.0.0/8'])).toBe('198.51.100.7'));
  it('peer fidato senza XFF → peer', () => expect(resolveClientIp('10.0.0.2', undefined, ['10.0.0.0/8'])).toBe('10.0.0.2'));
  it('peer fidato con XFF vuoto → peer', () => expect(resolveClientIp('10.0.0.2', ' , ', ['10.0.0.0/8'])).toBe('10.0.0.2'));
  it('tutti fidati → il piu\' a sinistra', () =>
    expect(resolveClientIp('10.0.0.2', '10.1.1.1, 10.0.0.5', ['10.0.0.0/8'])).toBe('10.1.1.1'));
  it('voce XFF non valida: ci si ferma all\'ultimo indirizzo valido', () =>
    expect(resolveClientIp('10.0.0.2', '6.6.6.6, garbage, 10.0.0.5', ['10.0.0.0/8'])).toBe('10.0.0.5'));
  it('voce non valida subito a destra → peer', () =>
    expect(resolveClientIp('10.0.0.2', '6.6.6.6, 1.2.3.4:80', ['10.0.0.0/8'])).toBe('10.0.0.2'));
  it('nessun CIDR fidato → peer', () => expect(resolveClientIp('10.0.0.2', '6.6.6.6', [])).toBe('10.0.0.2'));
  it('peer IPv4-mapped IPv6 normalizzato e confrontato come IPv4', () => {
    expect(resolveClientIp('::ffff:10.0.0.2', '198.51.100.7', ['10.0.0.0/8'])).toBe('198.51.100.7');
    expect(resolveClientIp('::ffff:203.0.113.9', '1.2.3.4', ['10.0.0.0/8'])).toBe('203.0.113.9');
  });
  it('zone id di una voce XFF scritta dal client rimosso', () =>
    expect(resolveClientIp('10.0.0.2', 'fe80::1%evil<script>', ['10.0.0.0/8'])).toBe('fe80::1'));
  it('CIDR IPv6', () =>
    expect(resolveClientIp('fd00::1', '2001:db8::7, fd00::2', ['fd00::/8'])).toBe('2001:db8::7'));
});

describe('truncateIp', () => {
  it('tronca IPv4 a /24', () => expect(truncateIp('198.51.100.7')).toBe('198.51.100.0/24'));
  it('tronca IPv6 a /48', () => expect(truncateIp('2001:db8:abcd:12::1')).toBe('2001:db8:abcd::/48'));
  it('IPv6 con gruppo zero nel /48 compresso', () => expect(truncateIp('2001:db8:0:1::1')).toBe('2001:db8::/48'));
  it('IPv6 forma estesa e maiuscole', () =>
    expect(truncateIp('2001:0DB8:ABCD:0012:0000:0000:0000:0001')).toBe('2001:db8:abcd::/48'));
  it('IPv6 con zone id', () => expect(truncateIp('fe80:1:2:3::1%eth0')).toBe('fe80:1:2::/48'));
  it('IPv4-mapped IPv6 → /24 IPv4', () => expect(truncateIp('::ffff:198.51.100.7')).toBe('198.51.100.0/24'));
  it('::1 → ::/48', () => expect(truncateIp('::1')).toBe('::/48'));
  it('input non valido → errore', () => expect(() => truncateIp('not-an-ip')).toThrow());
});

describe('cidrBlockList', () => {
  it('costruisce la lista da CIDR validi', () => {
    const list = cidrBlockList(['10.0.0.0/8', 'fd00::/8']);
    expect(list.check('10.1.2.3', 'ipv4')).toBe(true);
    expect(list.check('169.254.169.254', 'ipv4')).toBe(false);
    expect(list.check('fd00::1', 'ipv6')).toBe(true);
  });
  it.each(['10.0.0.5', 'intranet.local', '10.0.0.0/33', '10.0.0.0/', '/8', '10.0.0.0/8/1', 'fd00::/129', '10.0.0.0/x', '10.0.0.0/ 8', '10.0.0.0/-1'])(
    'voce malformata %s: InvalidCidrError, mai prefisso 0',
    (entry) => expect(() => cidrBlockList([entry])).toThrow(InvalidCidrError),
  );
});
