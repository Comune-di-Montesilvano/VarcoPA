import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { asAdmin, asViewer, fetchMock, mockApi, resetApi } from '../test/helpers';
import { Imports } from './Imports';

const PENDING_ID = '22222222-2222-4222-8222-222222222222';

function runs() {
  return [
    { id: '3', trigger: 'manual', status: 'pending_confirmation', startedAt: '2026-12-10T09:00:00.000Z', finishedAt: '2026-12-10T09:01:00.000Z', rows: 800, error: null, versionId: PENDING_ID, versionStatus: 'pending_confirmation' },
    { id: '2', trigger: 'cron', status: 'failed', startedAt: '2026-12-09T03:00:00.000Z', finishedAt: '2026-12-09T03:00:05.000Z', rows: null, error: 'timeout', versionId: null, versionStatus: null },
  ];
}

describe('Import', () => {
  beforeEach(() => {
    resetApi();
    asAdmin();
    mockApi('/api/admin/imports/scuole', runs());
  });

  it('viewer non vede "Importa ora"', async () => {
    asViewer();
    render(<Imports />);
    expect(await screen.findByText('timeout')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /importa ora/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /conferma/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /ripristina/i })).toBeNull();
  });

  it('"Importa ora" accoda un import manuale', async () => {
    const user = userEvent.setup();
    mockApi('/api/admin/imports/scuole/run', { jobId: 'manual-scuole' }, { status: 202 });
    render(<Imports />);
    await user.click(await screen.findByRole('button', { name: /importa ora/i }));
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/imports/scuole/run', expect.objectContaining({ method: 'POST' }));
    expect(await screen.findByText(/import accodato/i)).toBeInTheDocument();
  });

  it('conferma della versione in attesa chiede conferma e chiama confirm', async () => {
    const user = userEvent.setup();
    mockApi(`/api/admin/imports/scuole/versions/${PENDING_ID}/confirm`, { activeVersionId: PENDING_ID });
    render(<Imports />);
    await user.click(await screen.findByRole('button', { name: /conferma versione/i }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /attiva versione/i }));
    expect(fetchMock).toHaveBeenCalledWith(`/api/admin/imports/scuole/versions/${PENDING_ID}/confirm`, expect.objectContaining({ method: 'POST' }));
  });

  it('il rollback rifiutato mostra l\'errore del server', async () => {
    const user = userEvent.setup();
    mockApi('/api/admin/imports/scuole/rollback', { errore: 'nessuna versione precedente' }, { status: 409 });
    render(<Imports />);
    await user.click(await screen.findByRole('button', { name: /ripristina versione precedente/i }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /^ripristina$/i }));
    expect(await screen.findByText('nessuna versione precedente')).toBeInTheDocument();
  });
});
