export type AdminRole = 'admin' | 'viewer';

export interface AdminPrincipal {
  username: string;
  role: AdminRole;
}

export const ADMIN_ROLES: readonly AdminRole[] = ['admin', 'viewer'];

export function isAdminRole(v: unknown): v is AdminRole {
  return v === 'admin' || v === 'viewer';
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Utente admin autenticato, impostato da AdminAuthGuard. */
      adminPrincipal?: AdminPrincipal;
      /** Token della sessione admin (dal cookie), impostato da AdminAuthGuard; mai in log. */
      adminSessionToken?: string;
    }
  }
}
