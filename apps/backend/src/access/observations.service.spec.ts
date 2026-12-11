import { describe, it, expect, vi } from 'vitest';
import type { Request } from 'express';
import {
  DAILY_ROW_CAP,
  DAILY_ROW_CAPS,
  groupOf,
  MAX_FLUSH_ATTEMPTS,
  dayOf,
  ObservationsService,
  normalizeObservation,
  sanitize,
  withoutQuery,
  type ObservationInput,
  type ObservationsDb,
} from './observations.service.js';

const base: ObservationInput = {
  surface: 'public',
  kind: 'no_key',
  status: 401,
  keyId: null,
  origin: 'https://o.example',
  referer: '',
  path: '/public/scuole',
  ip: '203.0.113.77',
  userAgent: 'ua',
};
const NOW = Date.UTC(2026, 11, 11, 10, 0, 0);

describe('sanitize / withoutQuery', () => {
  it('ASCII prima, poi troncamento (multibyte → ? per carattere)', () => {
    expect(sanitize('é'.repeat(300), 255)).toBe('?'.repeat(255));
    expect(Buffer.byteLength(sanitize('😀'.repeat(300), 200))).toBe(200);
  });
  it('controlli e DEL → ?', () => expect(sanitize('a\nb\tc\x7f', 10)).toBe('a?b?c?'));
  it('non stringa → vuoto', () => expect(sanitize(undefined, 10)).toBe(''));
  it('query e frammento rimossi', () => {
    expect(withoutQuery('/x?token=SEGRETO')).toBe('/x');
    expect(withoutQuery('https://a.example/f#frag?x')).toBe('https://a.example/f');
  });
});

describe('normalizeObservation', () => {
  it('IP troncato, path senza query, limiti di colonna, giorno Europe/Rome', () => {
    const r = normalizeObservation(
      { ...base, ip: '2001:db8:1234:5678::1', path: '/private/x?token=SEGRETO', referer: 'https://r.example/p?q=1', userAgent: 'u'.repeat(500), origin: 'o'.repeat(500) },
      NOW,
    );
    expect(r).toMatchObject({ ipTrunc: '2001:db8:1234::/48', path: '/private/x', referer: 'https://r.example/p', day: '2026-12-11' });
    expect(r.userAgent).toHaveLength(200);
    expect(r.origin).toHaveLength(255);
    expect(JSON.stringify(r)).not.toContain('SEGRETO');
  });
  it('IPv4 → /24', () => expect(normalizeObservation(base, NOW).ipTrunc).toBe('203.0.113.0/24'));
  it('IP non valido → vuoto, mai il testo originale', () => expect(normalizeObservation({ ...base, ip: 'not-an-ip' }, NOW).ipTrunc).toBe(''));
  it('path lungo troncato a 200', () => expect(normalizeObservation({ ...base, path: '/' + 'a'.repeat(400) }, NOW).path).toHaveLength(200));
});

function fakeDb(): ObservationsDb & { calls: { sql: string; params?: unknown[] }[] } {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const m = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes('count(*)')) return [{ n: 0 }];
      return [];
    }),
  };
  return { calls, query: m.query, transaction: (run) => run(m) };
}

describe('ObservationsService (buffer)', () => {
  it('stessa combinazione aggregata in una riga con contatore', async () => {
    const db = fakeDb();
    const svc = new ObservationsService(db, () => NOW);
    for (let i = 0; i < 3; i++) svc.record(base);
    await svc.flush();
    const upsert = db.calls.find((c) => c.sql.includes('insert into access_observations'));
    expect(upsert?.params?.[10]).toEqual([3]);
  });

  it('buffer limitato: oltre il tetto le nuove combinazioni vanno in "(altro)"', async () => {
    const db = fakeDb();
    const svc = new ObservationsService(db, () => NOW);
    for (let i = 0; i < DAILY_ROW_CAPS.access + 100; i++) svc.record({ ...base, origin: `https://o${i}.example` });
    await svc.flush();
    const upsert = db.calls.find((c) => c.sql.includes('insert into access_observations'));
    const origins = upsert?.params?.[5] as string[];
    expect(origins).toHaveLength(DAILY_ROW_CAPS.access + 1);
    expect(origins).toContain('(altro)');
  });

  it('tetti per gruppo: un flusso di not_found non fa collassare legacy e no_key', async () => {
    const db = fakeDb();
    const svc = new ObservationsService(db, () => NOW);
    for (let i = 0; i < DAILY_ROW_CAP + 100; i++) {
      svc.record({ ...base, kind: 'not_found', status: 404, origin: '', path: `/scan/${i}` });
    }
    svc.record({ ...base, kind: 'legacy', status: 410, origin: 'https://legacy.example', path: '/scuole.php' });
    svc.record({ ...base, kind: 'no_key', origin: 'https://nuovo.example' });
    await svc.flush();
    const upsert = db.calls.find((c) => c.sql.includes('insert into access_observations'));
    const kinds = upsert?.params?.[2] as string[];
    const origins = upsert?.params?.[5] as string[];
    const paths = upsert?.params?.[7] as string[];
    expect(kinds.filter((k) => k === 'not_found')).toHaveLength(DAILY_ROW_CAPS.scan + 1);
    expect(paths).toContain('(altro)');
    expect(origins).toContain('https://legacy.example');
    expect(origins).toContain('https://nuovo.example');
  });

  it('gruppi dei tipi', () => {
    expect(groupOf('legacy')).toBe('legacy');
    for (const k of ['no_key', 'unknown_key', 'origin_not_allowed', 'rate_limited'] as const) expect(groupOf(k)).toBe('access');
    for (const k of ['not_found', 'bad_path', 'method_not_allowed'] as const) expect(groupOf(k)).toBe('scan');
    for (const k of ['login_failed', 'forbidden_role', 'bad_request'] as const) expect(groupOf(k)).toBe('admin');
    expect(DAILY_ROW_CAP).toBe(5000);
  });

  it('flush fallito: voci rimesse nel buffer e riscritte al flush successivo', async () => {
    const db = fakeDb();
    let fail = true;
    const tx = db.transaction;
    db.transaction = (run) => (fail ? Promise.reject(new Error('db giu')) : tx(run));
    const svc = new ObservationsService(db, () => NOW);
    svc.record(base);
    await svc.flush();
    fail = false;
    await svc.flush();
    expect(db.calls.some((c) => c.sql.includes('insert into access_observations'))).toBe(true);
  });

  it('recordRejection legge solo header e path, mai X-Api-Key', async () => {
    const db = fakeDb();
    const svc = new ObservationsService(db, () => NOW);
    const req = {
      headers: { origin: 'https://o.example', referer: 'https://o.example/f?t=1', 'user-agent': 'UA', 'x-api-key': 'vpa1p.SEGRETO' },
      originalUrl: '/public/scuole?token=SEGRETO',
      clientIp: '198.51.100.9',
    } as unknown as Request;
    svc.recordRejection(req, 401, 'no_key', 'public');
    await svc.flush();
    const upsert = db.calls.find((c) => c.sql.includes('insert into access_observations'));
    expect(JSON.stringify(upsert?.params)).not.toContain('SEGRETO');
    expect(upsert?.params?.[7]).toEqual(['/public/scuole']);
    expect(upsert?.params?.[8]).toEqual(['198.51.100.0/24']);
  });

  it('record non lancia mai', () => {
    const svc = new ObservationsService(fakeDb(), () => {
      throw new Error('x');
    });
    expect(() => svc.record(base)).not.toThrow();
  });

  it('flush parziale su piu\' giorni: rimesse solo le voci del giorno fallito (nessun doppio conteggio)', async () => {
    let t = Date.UTC(2026, 11, 11, 12, 0, 0);
    const failDays = new Set(['2026-12-12']);
    const written: string[] = [];
    const m = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('update access_observations') && failDays.has(params?.[0] as string)) throw new Error('riga rotta');
        if (sql.includes('insert into access_observations')) written.push(params?.[0] as string);
        if (sql.includes('count(*)')) return [{ n: 0 }];
        return [];
      }),
    };
    const db: ObservationsDb = { query: m.query, transaction: (run) => run(m) };
    const svc = new ObservationsService(db, () => t);
    svc.record(base);
    t += 86_400_000;
    svc.record(base);
    await svc.flush();
    expect(written).toEqual(['2026-12-11']);
    failDays.clear();
    await svc.flush();
    expect(written).toEqual(['2026-12-11', '2026-12-12']);
  });

  it(`dopo ${MAX_FLUSH_ATTEMPTS} flush falliti le voci sono scartate (le scritture successive non restano bloccate)`, async () => {
    const db = fakeDb();
    const tx = vi.fn((_run: unknown) => Promise.reject(new Error('sempre rotto')));
    db.transaction = tx as unknown as ObservationsDb['transaction'];
    const svc = new ObservationsService(db, () => NOW);
    svc.record(base);
    for (let i = 0; i < MAX_FLUSH_ATTEMPTS + 2; i++) await svc.flush();
    expect(tx).toHaveBeenCalledTimes(MAX_FLUSH_ATTEMPTS);
  });
});

describe('dayOf (Europe/Rome)', () => {
  it('23:30 UTC dell\'11 dicembre e\' gia\' il 12 a Roma', () => expect(dayOf(Date.UTC(2026, 11, 11, 23, 30))).toBe('2026-12-12'));
  it('estate (UTC+2)', () => expect(dayOf(Date.UTC(2026, 6, 1, 22, 30))).toBe('2026-07-02'));
  it('22:59 UTC di dicembre resta l\'11', () => expect(dayOf(Date.UTC(2026, 11, 11, 22, 59))).toBe('2026-12-11'));
});
