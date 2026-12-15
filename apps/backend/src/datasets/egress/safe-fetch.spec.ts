import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EgressError, isForbiddenAddress, safeFetch, type SafeFetchOptions, validateSourceUrl } from './safe-fetch.js';

// Coppia self-signed SOLO PER TEST (vedi intestazione dei file PEM).
const tlsDir = new URL('../../test-support/tls/', import.meta.url);
const cert = readFileSync(new URL('test-only.cert.pem', tlsDir));
const key = readFileSync(new URL('test-only.key.pem', tlsDir));

const resolving =
  (...addresses: string[]): SafeFetchOptions['lookup'] =>
  () =>
    Promise.resolve(addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));

const base: SafeFetchOptions = { timeoutMs: 5000, maxBytes: 1024 * 1024, internalAllow: [] };
const optsResolving = (...addresses: string[]): SafeFetchOptions => ({ ...base, lookup: resolving(...addresses) });

let server: Server;
let origin: string;
let seenHost: string | undefined;
let seenServername: string | undefined;
let seenAccept: string | undefined;
// Il server di test risolve a 127.0.0.1: ammesso solo tramite internalAllow.
const allowLocal: SafeFetchOptions = { ...base, ca: cert, internalAllow: ['127.0.0.1/32'], lookup: resolving('127.0.0.1') };

beforeAll(async () => {
  server = createServer({ key, cert }, (req, res) => {
    seenHost = req.headers.host;
    seenAccept = req.headers.accept;
    seenServername = (req.socket as unknown as { servername?: string }).servername;
    switch (req.url) {
      case '/ok':
        res.end('hello');
        return;
      case '/redirect':
        res.writeHead(302, { location: 'https://169.254.169.254/' }).end();
        return;
      case '/big':
        res.writeHead(200);
        res.end(Buffer.alloc(64 * 1024, 'x'));
        return;
      case '/big-declared':
        res.writeHead(200, { 'content-length': String(64 * 1024) });
        res.end(Buffer.alloc(64 * 1024, 'x'));
        return;
      case '/500':
        res.writeHead(500).end('SECRET-BODY');
        return;
      case '/slow':
        res.writeHead(200);
        res.write('a');
        return; // mai chiusa
      default:
        res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `https://varcopa.test:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe('validateSourceUrl', () => {
  it('rifiuta http://', () => expect(() => validateSourceUrl('http://dati.istruzione.it/x.json')).toThrow(EgressError));
  it('rifiuta credenziali nell URL', () =>
    expect(() => validateSourceUrl('https://u:p@dati.istruzione.it/x')).toThrow(EgressError));
  it('rifiuta URL non valido', () => expect(() => validateSourceUrl('not a url')).toThrow(EgressError));
  it.each(['https://10.0.0.1/', 'https://127.0.0.1/', 'https://[::1]/', 'https://[::ffff:192.168.1.1]/', 'https://169.254.169.254/'])(
    'rifiuta IP letterale privato %s',
    (url) => expect(() => validateSourceUrl(url)).toThrow(expect.objectContaining({ reason: 'resolved_private' })),
  );
  it('ammette IP letterale interno se in internalAllow', () =>
    expect(() => validateSourceUrl('https://10.0.0.1/', ['10.0.0.0/8'])).not.toThrow());
  it.each([['10.0.0.5'], ['intranet.local']])('allowlist malformata %s: EgressError config anche per host non IP', (entry) => {
    expect(() => validateSourceUrl('https://dati.istruzione.it/x', [entry])).toThrow(expect.objectContaining({ reason: 'config' }));
    expect(() => validateSourceUrl('https://10.0.0.5/x', [entry])).toThrow(EgressError);
  });
  it('ammette https pubblico con porta esplicita', () => {
    expect(() => validateSourceUrl('https://dati.istruzione.it/x.json')).not.toThrow();
    expect(() => validateSourceUrl('https://dati.istruzione.it:8443/x.json')).not.toThrow();
    expect(() => validateSourceUrl('https://8.8.8.8/x.json')).not.toThrow();
  });
});

describe('isForbiddenAddress', () => {
  it.each([
    '0.1.2.3', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255',
    '192.0.0.8', '192.168.1.1', '198.18.0.1', '198.19.255.255', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:10.0.0.1', '::ffff:127.0.0.1', '64:ff9b::808:808', 'fc00::1', 'fd12::1', 'fe80::1', 'fe80::1%eth0', 'ff02::1',
  ])('rifiuta %s', (ip) => expect(isForbiddenAddress(ip, [])).toBe(true));
  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2001:4860:4860::8888', '::ffff:8.8.8.8'])('ammette %s', (ip) =>
    expect(isForbiddenAddress(ip, [])).toBe(false),
  );
  it('internalAllow prevale sulla denylist', () => {
    expect(isForbiddenAddress('10.1.2.3', ['10.1.0.0/16'])).toBe(false);
    expect(isForbiddenAddress('::ffff:10.1.2.3', ['10.1.0.0/16'])).toBe(false);
    expect(isForbiddenAddress('fd00::5', ['fd00::/64'])).toBe(false);
  });
  it('rifiuta testo non IP', () => expect(isForbiddenAddress('localhost', [])).toBe(true));
  it.each([['10.0.0.5'], ['intranet.local'], ['10.0.0.0/33'], ['10.0.0.0/'], ['10.0.0.0/8/1'], ['fd00::/129'], ['10.0.0.0/x']])(
    'allowlist malformata %s: EgressError config, mai allargata',
    (entry) => {
      const call = () => isForbiddenAddress('169.254.169.254', [entry]);
      expect(call).toThrow(EgressError);
      expect(call).toThrow(expect.objectContaining({ reason: 'config' }));
    },
  );
});

describe('safeFetch', () => {
  it('rifiuta host che risolve a 10.x', async () =>
    expect(safeFetch('https://intranet.test/x', optsResolving('10.1.2.3'))).rejects.toMatchObject({ reason: 'resolved_private' }));
  it('rifiuta 169.254.169.254', async () =>
    expect(safeFetch('https://meta.test/', optsResolving('169.254.169.254'))).rejects.toMatchObject({ reason: 'resolved_private' }));
  it('rifiuta se anche uno solo degli indirizzi risolti e privato', async () =>
    expect(safeFetch('https://mixed.test/', optsResolving('8.8.8.8', '127.0.0.1'))).rejects.toMatchObject({
      reason: 'resolved_private',
    }));
  it('rifiuta http:// prima di risolvere', async () =>
    expect(safeFetch('http://dati.istruzione.it/x', optsResolving('8.8.8.8'))).rejects.toMatchObject({ reason: 'scheme' }));

  it('ammette IP interno se in internalAllow, con SNI e Host originali', async () => {
    const body = await safeFetch(`${origin}/ok`, allowLocal);
    expect(body).toBeInstanceOf(Buffer);
    expect(body.toString()).toBe('hello');
    expect(seenServername).toBe('varcopa.test');
    expect(seenHost).toBe(new URL(origin).host);
  });
  it('Accept di default */*, sostituibile', async () => {
    await safeFetch(`${origin}/ok`, allowLocal);
    expect(seenAccept).toBe('*/*');
    await safeFetch(`${origin}/ok`, { ...allowLocal, accept: 'application/sparql-results+json' });
    expect(seenAccept).toBe('application/sparql-results+json');
  });
  it('senza internalAllow il server locale e rifiutato', async () =>
    expect(safeFetch(`${origin}/ok`, { ...allowLocal, internalAllow: [] })).rejects.toMatchObject({ reason: 'resolved_private' }));
  it('verifica il certificato: senza ca di test fallisce (network)', async () => {
    const noCa: SafeFetchOptions = { ...allowLocal };
    delete noCa.ca;
    await expect(safeFetch(`${origin}/ok`, noCa)).rejects.toMatchObject({ reason: 'network', message: expect.stringMatching(/CERT|SIGNED/) as unknown });
  });
  it('non segue redirect', async () =>
    expect(safeFetch(`${origin}/redirect`, allowLocal)).rejects.toMatchObject({ reason: 'redirect' }));
  it('interrompe oltre maxBytes in streaming', async () =>
    expect(safeFetch(`${origin}/big`, { ...allowLocal, maxBytes: 1024 })).rejects.toMatchObject({ reason: 'too_large' }));
  it('rifiuta subito Content-Length oltre maxBytes', async () =>
    expect(safeFetch(`${origin}/big-declared`, { ...allowLocal, maxBytes: 1024 })).rejects.toMatchObject({ reason: 'too_large' }));
  it('errore http non include il body remoto', async () => {
    const e = (await safeFetch(`${origin}/500`, allowLocal).catch((x: unknown) => x)) as EgressError;
    expect(e).toBeInstanceOf(EgressError);
    expect(e.reason).toBe('http_status');
    expect(e.message).toContain('500');
    expect(e.message).not.toContain('SECRET-BODY');
  });
  it('timeout copre anche il body', async () =>
    expect(safeFetch(`${origin}/slow`, { ...allowLocal, timeoutMs: 300 })).rejects.toMatchObject({ reason: 'timeout' }));
  it('allowlist malformata: config, nessuna connessione', async () =>
    expect(safeFetch(`${origin}/ok`, { ...allowLocal, internalAllow: ['127.0.0.1'] })).rejects.toMatchObject({ reason: 'config' }));
  it('errore DNS → network', async () =>
    expect(
      safeFetch('https://nx.test/', { ...base, lookup: () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFOUND' })) }),
    ).rejects.toMatchObject({ reason: 'network' }));
});
