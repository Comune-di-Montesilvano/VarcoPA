import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import type { AppSettingsService } from '../../settings/app-settings.service.js';

/**
 * Blocco irreversibile (per istanza) del mock LDAP, come in ComunicaPA.
 *
 * `LDAP_HOST=mock` abilita le credenziali di sviluppo (admin/admin,
 * viewer/viewer). Al primo login riuscito con LDAP reale si scrive in
 * app_settings `system.authRealSeen` (timestamp ISO); da quel momento un avvio
 * con `LDAP_HOST=mock` sullo stesso DB viene rifiutato. In production il mock
 * e' rifiutato comunque (anche da loadBootstrapConfig).
 *
 * La chiave sta in SYSTEM_SETTING_DEFAULTS, non in SETTING_DEFAULTS: non e'
 * elencata ne' modificabile dalle impostazioni dell'admin UI.
 *
 * Limiti noti: un'istanza nata in mock e mai usata con LDAP reale non ha il
 * marker; cancellare il volume del DB lo azzera. Solo in sviluppo locale, per
 * tornare al mock: `DELETE FROM app_settings WHERE key = 'system.authRealSeen';`
 */
export const AUTH_REAL_SEEN_KEY = 'system.authRealSeen';

export class AuthModeLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthModeLockError';
  }
}

type Settings = Pick<AppSettingsService, 'get' | 'set'>;

/** Da chiamare all'avvio dell'api: lancia se il mock LDAP non e' ammesso su questa istanza. */
export async function assertAuthModeAllowed(cfg: BootstrapConfig, settings: Settings): Promise<void> {
  if (!cfg.ldap.mock) return;
  if (cfg.nodeEnv === 'production') {
    throw new AuthModeLockError('LDAP_HOST=mock non e\' consentito in production');
  }
  let seen: unknown;
  try {
    seen = await settings.get<unknown>(AUTH_REAL_SEEN_KEY);
  } catch (err) {
    // Senza il marker non si puo' escludere che l'istanza sia reale: avvio rifiutato.
    throw new AuthModeLockError(
      `LDAP_HOST=mock: impossibile leggere "${AUTH_REAL_SEEN_KEY}" (${err instanceof Error ? err.message : String(err)}); avvio rifiutato`,
    );
  }
  if (seen) {
    throw new AuthModeLockError(
      `LDAP_HOST=mock rifiutato: questa istanza ha gia' autenticato utenti con LDAP reale ("${AUTH_REAL_SEEN_KEY}" in app_settings). ` +
        `Configurare l'LDAP reale; solo in sviluppo locale: DELETE FROM app_settings WHERE key = '${AUTH_REAL_SEEN_KEY}';`,
    );
  }
}

/**
 * Scrive il marker al primo login LDAP reale. Conta solo che esista: due login
 * concorrenti possono al piu' riscriverne il timestamp.
 */
export async function markRealAuthSeen(settings: Settings, now: () => Date = () => new Date()): Promise<void> {
  if (await settings.get<unknown>(AUTH_REAL_SEEN_KEY)) return;
  await settings.set(AUTH_REAL_SEEN_KEY, now().toISOString(), 'system');
}
