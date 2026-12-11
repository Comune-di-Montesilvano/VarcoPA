import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { KEY_A, observation } from '../test/fixtures';
import { asAdmin, asViewer, fetchMock, mockApi, resetApi, sentBody } from '../test/helpers';
import { Legacy } from './Legacy';

describe('Client legacy', () => {
  beforeEach(() => {
    resetApi();
    asAdmin();
    mockApi('/api/admin/legacy', { items: [observation({ kind: 'legacy', status: 410, path: '/scuole.php', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })], truncated: false });
    mockApi('/api/admin/public-keys', [KEY_A]);
  });

  it('chiamate non GET (405) e preflight (204) sono indicate accanto al path', async () => {
    mockApi('/api/admin/legacy', {
      items: [
        observation({ kind: 'legacy', status: 405, path: '/scuole.php' }),
        observation({ kind: 'legacy', status: 204, path: '/api/scuole.php' }),
      ],
      truncated: false,
    });
    render(<Legacy />);
    expect(await screen.findByText(/metodo diverso da GET/)).toBeInTheDocument();
    expect(screen.getByText(/preflight OPTIONS/)).toBeInTheDocument();
  });

  it('Censisci da Client legacy chiama enroll con l\'origine', async () => {
    const user = userEvent.setup();
    mockApi('/api/admin/legacy/enroll', { record: { ...KEY_A, origins: [...KEY_A.origins, 'https://altro.example'] } });
    render(<Legacy />);
    await user.click(await screen.findByRole('button', { name: /censisci https:\/\/altro\.example/i }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByLabelText(/chiave esistente/i));
    await user.selectOptions(within(dialog).getByLabelText(/^chiave$/i), KEY_A.id);
    await user.click(within(dialog).getByRole('button', { name: /^censisci$/i }));
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/legacy/enroll', expect.objectContaining({ body: expect.stringContaining('https://altro.example') }));
    expect(sentBody('/api/admin/legacy/enroll', 'POST')).toEqual({ origin: 'https://altro.example', keyId: KEY_A.id });
    expect(await screen.findByText(/origine aggiunta/i)).toBeInTheDocument();
  });

  it('censimento con nuova chiave mostra il token', async () => {
    const user = userEvent.setup();
    mockApi('/api/admin/legacy/enroll', { record: { ...KEY_A, id: 'DDDDDDDDDDDDDDDD', name: 'Altro sito' }, token: 'vpa1p.DDDDDDDDDDDDDDDD.eA' }, { status: 201 });
    render(<Legacy />);
    await user.click(await screen.findByRole('button', { name: /censisci https:\/\/altro\.example/i }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/nome della nuova chiave/i), 'Altro sito');
    await user.click(within(dialog).getByRole('button', { name: /^censisci$/i }));
    expect(sentBody('/api/admin/legacy/enroll', 'POST')).toEqual({ origin: 'https://altro.example', name: 'Altro sito' });
    expect(await screen.findByDisplayValue(/vpa1p\./)).toBeInTheDocument();
  });

  it('mostra il user agent del client come testo', async () => {
    render(<Legacy />);
    expect(await screen.findByRole('columnheader', { name: /user agent/i })).toBeInTheDocument();
    expect(screen.getByText('Mozilla/5.0 (X11; Linux x86_64)')).toBeInTheDocument();
  });

  it('"Censisci" resta disabilitato finche\' le chiavi non sono caricate', async () => {
    const original = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((input, init) => (input === '/api/admin/public-keys' ? new Promise<Response>(() => {}) : original!(input, init)));
    render(<Legacy />);
    expect(await screen.findByRole('button', { name: /censisci https:\/\/altro\.example/i })).toBeDisabled();
  });

  it('viewer non vede "Censisci"', async () => {
    asViewer();
    render(<Legacy />);
    expect(await screen.findByText('/scuole.php')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /censisci/i })).toBeNull();
  });
});
