import { describe, it, expect } from 'vitest';
import { isCanonicalRequestTarget } from './request-target.js';

describe('isCanonicalRequestTarget', () => {
  it.each(['/public/scuole', '/scuole.php', '/api/scuole.php', '/', '/public/scuole?q=a%2fb;c//d', '/public/a%20b'])(
    'accetta %s',
    (p) => expect(isCanonicalRequestTarget(p)).toBe(true),
  );

  it.each([
    '/public/..%2fprivate/x',
    '/public/%2e%2e/admin',
    '/public//scuole',
    '/public/scuole;x',
    '/public\\scuole',
    '/public/%252e%252e/x',
    '/public/./scuole',
    '/public/../private',
    'http://evil/public',
    '/public/%00',
  ])('rifiuta %s', (p) => expect(isCanonicalRequestTarget(p)).toBe(false));

  it.each([
    '/public/%2E%2E/admin',
    '/public/..%2Fprivate',
    '/public/%5c',
    '/public/%5C',
    '/public/%25',
    '/public/.',
    '/public/..',
    '//public',
    '/public/scuole//',
    '*',
    '',
    'public/scuole',
    'HTTP://evil/public',
    '/public/%zz',
    '/public/%2',
    '/public/%',
    '/public/%01',
    '/public/a%1fb',
    '/public/%1F',
    '/public/%7f',
    '/public/%7F',
    '/public/%c0%ae%c0%ae/x',
    '/public/%C0%AE',
    '/public/%c1%9c',
    '/public/%C1',
    '/public/scuole#frag',
  ])('rifiuta anche %s', (p) => expect(isCanonicalRequestTarget(p)).toBe(false));

  it.each(['/public/%20', '/public/%7e', '/public/%c3%a8', '/public/%2d'])('accetta codifiche lecite %s', (p) =>
    expect(isCanonicalRequestTarget(p)).toBe(true));

  it('il controllo riguarda solo il path, non la query', () => {
    expect(isCanonicalRequestTarget('/public/scuole?x=..')).toBe(true);
    expect(isCanonicalRequestTarget('/public/../x?ok')).toBe(false);
  });
});
