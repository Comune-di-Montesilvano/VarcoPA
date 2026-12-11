export interface DashOverrides {
  alerts?: string[];
  accessMode?: 'observe' | 'enforce';
  legacyCallers7d?: number;
  unknownAccess7d?: number;
  adminRejected7d?: number;
}

export function dash(o: DashOverrides = {}) {
  return {
    datasets: [
      {
        dataset: 'scuole',
        activeVersionId: o.alerts?.includes('no_active_version') ? null : '11111111-1111-4111-8111-111111111111',
        rows: o.alerts?.includes('no_active_version') ? null : 1234,
        activatedAt: '2026-12-10T08:00:00.000Z',
        lastRun: { status: 'succeeded', finishedAt: '2026-12-10T08:00:00.000Z', error: null },
        alerts: o.alerts ?? [],
      },
    ],
    legacyCallers7d: o.legacyCallers7d ?? 2,
    unknownAccess7d: o.unknownAccess7d ?? 15,
    adminRejected7d: o.adminRejected7d ?? 1,
    accessMode: o.accessMode ?? 'observe',
  };
}

export const KEY_A = { id: 'AAAAAAAAAAAAAAAA', name: 'Sito del Comune', origins: ['https://www.comune.example'], allowServer: false, status: 'active' };
export const KEY_R = { id: 'BBBBBBBBBBBBBBBB', name: 'Vecchio form', origins: [], allowServer: false, status: 'revoked' };

export function observation(o: Partial<Record<string, unknown>> = {}) {
  return {
    surface: 'public',
    kind: 'no_key',
    status: 401,
    keyId: null,
    origin: 'https://altro.example',
    referer: 'https://altro.example/pagina',
    path: '/public/scuole',
    ipTrunc: '203.0.113.0/24',
    count: 7,
    firstSeen: '2026-12-09T10:00:00.000Z',
    lastSeen: '2026-12-10T10:00:00.000Z',
    ...o,
  };
}
