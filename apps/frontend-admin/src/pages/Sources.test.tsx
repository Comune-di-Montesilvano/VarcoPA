import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { asAdmin, asViewer, mockApi, resetApi, sentBody } from '../test/helpers';
import { Sources } from './Sources';

const SRC = { dataset: 'scuole', url: 'https://dati.istruzione.it/scuole.csv', cron: '0 3 * * *', enabled: true, minRatio: 0.9 };

describe('Fonti', () => {
  beforeEach(() => {
    resetApi();
    asAdmin();
    mockApi('/api/admin/sources', [SRC], { method: 'GET' });
  });

  it('salva la fonte con la soglia convertita da percentuale', async () => {
    const user = userEvent.setup();
    mockApi('/api/admin/sources/scuole', { ...SRC, cron: '0 4 * * *', minRatio: 0.8 }, { method: 'PUT' });
    render(<Sources />);
    const cron = await screen.findByLabelText(/pianificazione/i);
    await user.clear(cron);
    await user.type(cron, '0 4 * * *');
    const ratio = screen.getByLabelText(/soglia/i);
    await user.clear(ratio);
    await user.type(ratio, '80');
    await user.click(screen.getByRole('button', { name: /salva/i }));
    expect(await screen.findByText(/fonte salvata/i)).toBeInTheDocument();
    expect(sentBody('/api/admin/sources/scuole', 'PUT')).toEqual({ url: SRC.url, cron: '0 4 * * *', enabled: true, minRatio: 0.8 });
  });

  it('viewer vede i campi in sola lettura e nessun salva', async () => {
    asViewer();
    render(<Sources />);
    expect(await screen.findByLabelText(/pianificazione/i)).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: /salva/i })).toBeNull();
  });
});
