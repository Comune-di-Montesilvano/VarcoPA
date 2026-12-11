import { describe, it, expect } from 'vitest';
import { requireTestDatabaseUrl } from './test-database-url.js';

describe('requireTestDatabaseUrl', () => {
  it('restituisce l\'URL quando TEST_DATABASE_URL e\' impostata', () => {
    expect(requireTestDatabaseUrl({ TEST_DATABASE_URL: 'postgres://u:p@h:5432/db' })).toBe('postgres://u:p@h:5432/db');
  });

  it('fallisce con un messaggio chiaro quando manca o e\' vuota', () => {
    expect(() => requireTestDatabaseUrl({})).toThrow(/TEST_DATABASE_URL non impostata/);
    expect(() => requireTestDatabaseUrl({ TEST_DATABASE_URL: '' })).toThrow(/TEST_DATABASE_URL non impostata/);
  });
});
