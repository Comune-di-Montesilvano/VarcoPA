import { vi, type Mock } from 'vitest';
import { setSession } from '../session';

interface Route {
  method?: string;
  status: number;
  body: unknown;
}

let routes: Map<string, Route[]> = new Map();

/** fetch finto: risponde con le rotte registrate da mockApi (path esatto, poi senza query). */
export let fetchMock: Mock<(input: string, init?: RequestInit) => Promise<Response>>;

function respond(route: Route): Response {
  if (route.status === 204) return new Response(null, { status: 204 });
  return new Response(JSON.stringify(route.body), {
    status: route.status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function resetApi(): void {
  routes = new Map();
  fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const candidates = [...(routes.get(input) ?? []), ...(routes.get(input.split('?')[0] as string) ?? [])];
    const route = candidates.find((r) => r.method === undefined || r.method === method);
    if (!route) return respond({ status: 404, body: { errore: `non mockato: ${method} ${input}` } });
    return respond(route);
  });
  vi.stubGlobal('fetch', fetchMock);
}

/** Registra una risposta per `path` (qualsiasi metodo, salvo `method`). Le ultime registrate vincono. */
export function mockApi(path: string, body: unknown, opts: { status?: number; method?: string } = {}): void {
  const list = routes.get(path) ?? [];
  list.unshift({ method: opts.method?.toUpperCase(), status: opts.status ?? 200, body });
  routes.set(path, list);
}

/** Corpo JSON della chiamata `method path` (l'ultima), o undefined. */
export function sentBody(path: string, method: string): unknown {
  const call = [...fetchMock.mock.calls].reverse().find(([url, init]) => url === path && (init?.method ?? 'GET') === method);
  const body = call?.[1]?.body;
  return typeof body === 'string' ? JSON.parse(body) : undefined;
}

export function asAdmin(): void {
  setSession({ username: 'mario', role: 'admin' });
}

export function asViewer(): void {
  setSession({ username: 'vera', role: 'viewer' });
}
