import { ADMIN_ANONYMOUS_SCOPE } from '../../http/surface.decorator.js';

/**
 * Scope admin: lettura (admin e viewer), scrittura (solo admin), anonimo
 * (senza sessione: solo AdminAuthController.login/logout, verificato
 * all'avvio e dalla guardia; il controllo Origin vale comunque).
 */
export const ADMIN_SCOPES = {
  read: 'admin:read',
  write: 'admin:write',
  anonymous: ADMIN_ANONYMOUS_SCOPE,
} as const;
