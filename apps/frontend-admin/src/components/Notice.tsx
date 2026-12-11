import type { ReactNode } from 'react';

/** Esito di un'azione: `error` e' annunciato subito (role=alert), il resto con role=status. */
export function Notice({ tone, children }: { tone: 'ok' | 'error' | 'warn' | 'info'; children: ReactNode }) {
  return (
    <p className={`notice notice--${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      {children}
    </p>
  );
}
