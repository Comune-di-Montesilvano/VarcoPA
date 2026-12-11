import { beforeEach, describe, expect, it } from 'vitest';
import { api, ApiError } from './api';
import { getSession, setSession } from './session';
import { fetchMock, mockApi, resetApi } from './test/helpers';

describe('api', () => {
  beforeEach(() => {
    resetApi();
    setSession({ username: 'mario', role: 'admin' });
  });

  it('invia JSON con credentials same-origin', async () => {
    mockApi('/api/admin/sources/scuole', { ok: true });
    await api('PUT', '/sources/scuole', { a: 1 });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/admin/sources/scuole');
    expect(init.credentials).toBe('same-origin');
    expect(init.body).toBe('{"a":1}');
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
  });

  it('un errore porta il messaggio `errore` del server', async () => {
    mockApi('/api/admin/x', { errore: 'URL non valido' }, { status: 400 });
    await expect(api('GET', '/x')).rejects.toEqual(new ApiError(400, 'URL non valido'));
  });

  it('senza `errore` usa un messaggio generico per status', async () => {
    mockApi('/api/admin/x', { message: 'Forbidden resource' }, { status: 403 });
    await expect(api('GET', '/x')).rejects.toThrow(/permessi/i);
  });

  it('401 chiude la sessione', async () => {
    mockApi('/api/admin/x', {}, { status: 401 });
    await expect(api('GET', '/x')).rejects.toBeInstanceOf(ApiError);
    expect(getSession()).toBeNull();
  });

  it('204 restituisce undefined', async () => {
    mockApi('/api/admin/x', null, { status: 204 });
    await expect(api('POST', '/x')).resolves.toBeUndefined();
  });
});
