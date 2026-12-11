import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { asAdmin, fetchMock, mockApi, resetApi } from '../test/helpers';
import { Audit } from './Audit';

describe('Audit', () => {
  beforeEach(() => {
    resetApi();
    asAdmin();
  });

  it('elenca le voci e carica la pagina successiva', async () => {
    const user = userEvent.setup();
    mockApi('/api/admin/audit', { items: [{ id: '10', at: '2026-12-10T10:00:00.000Z', actor: 'mario', action: 'access.mode', target: 'public.accessMode', before: { mode: 'observe' }, after: { mode: 'enforce' } }], nextBefore: '10' });
    mockApi('/api/admin/audit?limit=100&before=10', { items: [{ id: '9', at: '2026-12-09T10:00:00.000Z', actor: 'anna', action: 'auth.login', target: 'admin_session', before: null, after: null }], nextBefore: null });
    render(<Audit />);
    expect(await screen.findByText('access.mode')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /carica voci precedenti/i }));
    expect(await screen.findByText('auth.login')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/audit?limit=100&before=10', expect.anything());
    expect(screen.queryByRole('button', { name: /carica voci precedenti/i })).toBeNull();
  });
});
