import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { dash } from '../test/fixtures';
import { asAdmin, mockApi, resetApi } from '../test/helpers';
import { Dashboard } from './Dashboard';

describe('Dashboard', () => {
  beforeEach(() => {
    resetApi();
    asAdmin();
  });

  it('Dashboard mostra alert no_active_version', async () => {
    mockApi('/api/admin/dashboard', dash({ alerts: ['no_active_version'] }));
    render(<Dashboard />);
    expect(await screen.findByText(/nessun dato attivo/i)).toBeInTheDocument();
  });

  it('senza allarmi il dataset risulta in ordine, con contatori e modalita', async () => {
    mockApi('/api/admin/dashboard', dash({ legacyCallers7d: 3, unknownAccess7d: 42, accessMode: 'enforce' }));
    render(<Dashboard />);
    expect(await screen.findByText(/dati aggiornati/i)).toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.getByText(/obbligatoria/i)).toBeInTheDocument();
  });

  it('mostra import fallito e versione in attesa', async () => {
    mockApi('/api/admin/dashboard', dash({ alerts: ['import_failed', 'pending_confirmation'] }));
    render(<Dashboard />);
    expect(await screen.findByText(/ultimo import fallito/i)).toBeInTheDocument();
    expect(screen.getByText(/in attesa di conferma/i)).toBeInTheDocument();
  });
});
