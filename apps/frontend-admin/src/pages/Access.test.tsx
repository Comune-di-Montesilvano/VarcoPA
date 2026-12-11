import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { observation } from '../test/fixtures';
import { asAdmin, asViewer, fetchMock, mockApi, resetApi } from '../test/helpers';
import { Access } from './Access';

const ERR = 'nessuna chiave pubblica attiva: creare una chiave per il sito prima di attivare la modalita\' obbligatoria';

describe('Accessi non autorizzati', () => {
  beforeEach(() => {
    resetApi();
    asAdmin();
    mockApi('/api/admin/access/mode', { mode: 'observe', activeKeys: 0 }, { method: 'GET' });
    mockApi('/api/admin/access/observations', { items: [observation()], truncated: false });
  });

  it('passaggio a obbligatoria chiede conferma', async () => {
    const user = userEvent.setup();
    render(<Access />);
    await user.click(await screen.findByRole('button', { name: /passa a obbligatoria/i }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith('/api/admin/access/mode', expect.objectContaining({ method: 'PUT' }));
  });

  it('un 409 mostra l\'errore del server', async () => {
    const user = userEvent.setup();
    mockApi('/api/admin/access/mode', { errore: ERR }, { method: 'PUT', status: 409 });
    render(<Access />);
    await user.click(await screen.findByRole('button', { name: /passa a obbligatoria/i }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /attiva obbligatoria/i }));
    expect(await screen.findByText(ERR)).toBeInTheDocument();
    expect(JSON.parse(String(fetchMock.mock.calls.find(([u, i]) => u === '/api/admin/access/mode' && i?.method === 'PUT')?.[1]?.body))).toEqual({ mode: 'enforce' });
  });

  it('i filtri finiscono nella query', async () => {
    const user = userEvent.setup();
    render(<Access />);
    expect(await screen.findByText('/public/scuole')).toBeInTheDocument();
    expect(screen.getByText('203.0.113.0/24')).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText(/superficie/i), 'admin');
    await user.selectOptions(screen.getByLabelText(/^tipo/i), 'login_failed');
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/observations\?.*surface=admin.*kind=login_failed|observations\?.*kind=login_failed.*surface=admin/), expect.anything());
  });

  it('viewer non vede il cambio di modalita', async () => {
    asViewer();
    render(<Access />);
    expect(await screen.findByText('/public/scuole')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /passa a/i })).toBeNull();
  });
});
