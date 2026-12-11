import { useSyncExternalStore } from 'react';

export type Role = 'admin' | 'viewer';
export interface AdminUser {
  username: string;
  role: Role;
}

/**
 * Utente della sessione corrente, solo in memoria: il token sta nel cookie
 * HttpOnly `vpa_admin`, mai in localStorage/sessionStorage.
 */
let current: AdminUser | null = null;
const listeners = new Set<() => void>();

export function getSession(): AdminUser | null {
  return current;
}

export function setSession(user: AdminUser | null): void {
  current = user;
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useSession(): AdminUser | null {
  return useSyncExternalStore(subscribe, getSession, getSession);
}

/** Le azioni di modifica sono solo del ruolo admin (il server le rifiuta comunque al viewer). */
export function useCanWrite(): boolean {
  return useSession()?.role === 'admin';
}
