import type { Repository } from 'typeorm';
import type { SecretBox, SecretContext } from '../crypto/secret-box.js';
import { AppSetting } from './app-setting.entity.js';

export const SETTING_DEFAULTS = {
  'public.accessMode': 'observe',
  'alerts.staleDays': 3,
  'datasets.keepVersions': 3,
} as const;

/**
 * Chiavi di sistema: fuori da SETTING_DEFAULTS, quindi mai elencate ne'
 * modificabili dalle impostazioni dell'admin UI (es. il lock della modalita'
 * di autenticazione, vedi admin/auth/auth-mode-lock.ts).
 */
export const SYSTEM_SETTING_DEFAULTS = {
  'system.authRealSeen': false as string | false,
} as const;

export type SettingKey = keyof typeof SETTING_DEFAULTS | keyof typeof SYSTEM_SETTING_DEFAULTS;

const ALL_DEFAULTS: Record<SettingKey, unknown> = { ...SETTING_DEFAULTS, ...SYSTEM_SETTING_DEFAULTS };

const secretContext = (key: SettingKey): SecretContext => ({
  table: 'app_settings',
  recordId: key,
  field: 'value',
});

export class AppSettingsService {
  constructor(
    private readonly repo: Repository<AppSetting>,
    private readonly secretBox: SecretBox,
  ) {}

  /** Valore salvato oppure il default; una chiave cifrata non si legge con get(). */
  async get<T>(key: SettingKey): Promise<T> {
    const row = await this.repo.findOneBy({ key });
    if (!row) return ALL_DEFAULTS[key] as T;
    if (row.encrypted) throw new Error(`setting "${key}" is encrypted: use getSecret()`);
    return row.value as T;
  }

  async set<T>(key: SettingKey, value: T, actor: string): Promise<void> {
    await this.save(key, value as AppSetting['value'], false, actor);
  }

  /** null se assente; DecryptError (mai default) se il valore e' illeggibile. */
  async getSecret(key: SettingKey): Promise<string | null> {
    const row = await this.repo.findOneBy({ key });
    if (!row) return null;
    if (!row.encrypted || typeof row.value !== 'string') {
      throw new Error(`setting "${key}" is not a stored secret`);
    }
    return this.secretBox.decrypt(row.value, secretContext(key));
  }

  async setSecret(key: SettingKey, value: string, actor: string): Promise<void> {
    await this.save(key, this.secretBox.encrypt(value, secretContext(key)), true, actor);
  }

  private async save(key: SettingKey, value: AppSetting['value'], encrypted: boolean, actor: string): Promise<void> {
    await this.repo.upsert({ key, value, encrypted, updatedBy: actor, updatedAt: new Date() }, ['key']);
  }
}
