import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { KEY_A, KEY_R } from '../test/fixtures';
import { asAdmin, asViewer, fetchMock, mockApi, resetApi, sentBody } from '../test/helpers';
import { PublicKeys } from './PublicKeys';

const TOKEN = 'vpa1p.AAAAAAAAAAAAAAAA.c2VncmV0bw';

describe('Chiavi pubbliche', () => {
  beforeEach(() => {
    resetApi();
    asAdmin();
    mockApi('/api/admin/public-keys', [KEY_A, KEY_R], { method: 'GET' });
    mockApi('/api/admin/access/mode', { mode: 'observe', activeKeys: 1 });
  });

  it('creazione chiave mostra il token una volta', async () => {
    const user = userEvent.setup();
    mockApi('/api/admin/public-keys', { record: { ...KEY_A, id: 'CCCCCCCCCCCCCCCC', name: 'Form iscrizioni' }, token: TOKEN }, { method: 'POST', status: 201 });
    render(<PublicKeys />);
    await user.type(await screen.findByLabelText(/^nome/i), 'Form iscrizioni');
    await user.type(screen.getByLabelText(/origini ammesse/i), 'https://form.comune.example');
    await user.click(screen.getByRole('button', { name: /crea chiave/i }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByDisplayValue(/vpa1p\./)).toBeInTheDocument();
    expect(within(dialog).getByText(/X-Api-Key/)).toBeInTheDocument();
    expect(sentBody('/api/admin/public-keys', 'POST')).toEqual({ name: 'Form iscrizioni', origins: ['https://form.comune.example'], allowServer: false });

    await user.click(within(dialog).getByRole('button', { name: /ho copiato/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByDisplayValue(/vpa1p\./)).toBeNull();
  });

  it('"Mostra chiave" chiama reveal e mostra il token', async () => {
    const user = userEvent.setup();
    mockApi(`/api/admin/public-keys/${KEY_A.id}/reveal`, { token: TOKEN });
    render(<PublicKeys />);
    await user.click(await screen.findByRole('button', { name: /mostra chiave sito del comune/i }));
    expect(await screen.findByDisplayValue(TOKEN)).toBeInTheDocument();
  });

  it('revoca dell\'ultima chiave attiva in modalita obbligatoria avvisa del blocco del sito', async () => {
    const user = userEvent.setup();
    mockApi('/api/admin/access/mode', { mode: 'enforce', activeKeys: 1 });
    mockApi(`/api/admin/public-keys/${KEY_A.id}/revoke`, null, { status: 204 });
    render(<PublicKeys />);
    await user.click(await screen.findByRole('button', { name: /revoca sito del comune/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/ultima chiave attiva/i)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(`/api/admin/public-keys/${KEY_A.id}/revoke`, expect.anything());
    await user.click(within(dialog).getByRole('button', { name: /revoca comunque/i }));
    expect(fetchMock).toHaveBeenCalledWith(`/api/admin/public-keys/${KEY_A.id}/revoke`, expect.objectContaining({ method: 'POST' }));
  });

  it('viewer non vede creazione, reveal e revoca', async () => {
    asViewer();
    render(<PublicKeys />);
    expect(await screen.findByText('Sito del Comune')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /crea chiave/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /mostra chiave/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /revoca/i })).toBeNull();
  });
});
