import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from './App';
import { dash } from './test/fixtures';
import { mockApi, resetApi, sentBody } from './test/helpers';
import { setSession } from './session';

describe('App', () => {
  beforeEach(() => {
    resetApi();
    setSession(null);
    window.history.replaceState(null, '', '/');
  });

  it('senza sessione mostra il login; dopo il login la dashboard', async () => {
    const user = userEvent.setup();
    mockApi('/api/admin/auth/me', { errore: 'non autenticato' }, { status: 401 });
    mockApi('/api/admin/auth/login', { username: 'admin', role: 'admin' });
    mockApi('/api/admin/dashboard', dash());
    render(<App />);
    await user.type(await screen.findByLabelText(/utente/i), 'admin');
    await user.type(screen.getByLabelText(/password/i), 'admin');
    await user.click(screen.getByRole('button', { name: /accedi/i }));
    expect(await screen.findByRole('heading', { name: /cruscotto/i })).toBeInTheDocument();
    expect(sentBody('/api/admin/auth/login', 'POST')).toEqual({ username: 'admin', password: 'admin' });
  });

  it('credenziali errate mostrano l\'errore del server', async () => {
    const user = userEvent.setup();
    mockApi('/api/admin/auth/me', {}, { status: 401 });
    mockApi('/api/admin/auth/login', { errore: 'credenziali non valide' }, { status: 401 });
    render(<App />);
    await user.type(await screen.findByLabelText(/utente/i), 'admin');
    await user.type(screen.getByLabelText(/password/i), 'x');
    await user.click(screen.getByRole('button', { name: /accedi/i }));
    expect(await screen.findByText('credenziali non valide')).toBeInTheDocument();
  });

  it('server non raggiungibile all\'avvio: errore e "Riprova", non il login', async () => {
    const user = userEvent.setup();
    mockApi('/api/admin/auth/me', {}, { status: 503 });
    render(<App />);
    expect(await screen.findByRole('heading', { name: /server non raggiungibile/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /accedi/i })).toBeNull();
    mockApi('/api/admin/auth/me', {}, { status: 401 });
    await user.click(screen.getByRole('button', { name: /riprova/i }));
    expect(await screen.findByRole('button', { name: /accedi/i })).toBeInTheDocument();
  });

  it('mostra la versione dell\'applicazione nella sidebar', async () => {
    mockApi('/api/admin/auth/me', { username: 'mario', role: 'admin', version: 'v0.1.2' });
    mockApi('/api/admin/dashboard', {}, { status: 503 });
    render(<App />);
    expect(await screen.findByText('VarcoPA v0.1.2')).toBeInTheDocument();
  });

  it('un 401 durante la sessione riporta al login', async () => {
    mockApi('/api/admin/auth/me', { username: 'mario', role: 'admin' });
    mockApi('/api/admin/dashboard', { errore: 'sessione scaduta' }, { status: 401 });
    render(<App />);
    expect(await screen.findByRole('button', { name: /accedi/i })).toBeInTheDocument();
  });
});
