import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { DataSource } from 'typeorm';
import { requireTestDatabaseUrl } from '../test-support/test-database-url.js';
import { createTempDatabase } from '../database/test-db.js';
import { ENTITIES, MIGRATIONS } from '../database/schema.list.js';
import { SecretBox } from '../crypto/secret-box.js';
import { AppSetting } from './app-setting.entity.js';
import { AppSettingsService, SETTING_DEFAULTS, type SettingKey } from './app-settings.service.js';

describe('AppSettingsService', () => {
  let ds: DataSource;
  let drop: () => Promise<void>;
  let settings: AppSettingsService;
  const box = new SecretBox(new Map([['k1', Buffer.alloc(32, 7)]]), 'k1');

  beforeAll(async () => {
    const tmp = await createTempDatabase(requireTestDatabaseUrl(), 'set');
    drop = tmp.drop;
    ds = await new DataSource({
      type: 'postgres',
      url: tmp.url,
      entities: ENTITIES,
      migrations: MIGRATIONS,
      synchronize: false,
    }).initialize();
    await ds.runMigrations();
    settings = new AppSettingsService(ds.getRepository(AppSetting), box);
  });
  afterAll(async () => {
    await ds?.destroy();
    await drop?.();
  });
  beforeEach(() => ds.query('delete from app_settings'));

  it('get restituisce il default', async () => {
    expect(await settings.get('public.accessMode')).toBe('observe');
    expect(SETTING_DEFAULTS['alerts.staleDays']).toBe(3);
  });

  it('set poi get restituisce il valore e registra l\'attore', async () => {
    await settings.set('alerts.staleDays', 9, 'alice');
    expect(await settings.get('alerts.staleDays')).toBe(9);
    await settings.set('alerts.staleDays', 10, 'bob');
    expect(await settings.get('alerts.staleDays')).toBe(10);
    const [row] = await ds.query('select updated_by, encrypted from app_settings');
    expect(row).toEqual({ updated_by: 'bob', encrypted: false });
  });

  it('setSecret non salva il valore in chiaro e getSecret lo decifra', async () => {
    const key = 'public.accessMode' as SettingKey;
    await settings.setSecret(key, 'topsecret', 'test');
    const [row] = await ds.query('select value::text as value, encrypted from app_settings');
    expect(row.value).not.toContain('topsecret');
    expect(row.encrypted).toBe(true);
    expect(await settings.getSecret(key)).toBe('topsecret');
  });

  it('getSecret ritorna null se assente', async () => {
    expect(await settings.getSecret('public.accessMode')).toBeNull();
  });

  it('valore cifrato illeggibile lancia errore, non il default', async () => {
    const key = 'public.accessMode' as SettingKey;
    await settings.setSecret(key, 'topsecret', 'test');
    await ds.query(`update app_settings set value = '"v1:k1:AAAA:BBBB"'`);
    await expect(settings.getSecret(key)).rejects.toThrow();
  });

  it('un segreto spostato su un\'altra chiave non si decifra (AAD)', async () => {
    await settings.setSecret('public.accessMode', 'topsecret', 'test');
    await ds.query(`update app_settings set key = 'alerts.staleDays'`);
    await expect(settings.getSecret('alerts.staleDays')).rejects.toThrow();
  });

  it('get su chiave cifrata lancia invece di restituire il ciphertext', async () => {
    await settings.setSecret('public.accessMode', 'topsecret', 'test');
    await expect(settings.get('public.accessMode')).rejects.toThrow();
  });
});
