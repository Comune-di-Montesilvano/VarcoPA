import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildUrl, diffResults, resolveApiKey } from './compare-legacy.mjs';

test('chiave: argomento, altrimenti VARCOPA_API_KEY', () => {
  assert.equal(resolveApiKey('arg', { VARCOPA_API_KEY: 'env' }), 'arg');
  assert.equal(resolveApiKey(undefined, { VARCOPA_API_KEY: 'env' }), 'env');
  assert.equal(resolveApiKey('  ', { VARCOPA_API_KEY: ' env ' }), 'env');
  assert.equal(resolveApiKey(undefined, {}), '');
});

const s = (codice, extra = {}) => ({
  label: `NOME ${codice} (${codice})`,
  value: codice,
  codice_scuola: codice,
  nome_scuola: `NOME ${codice}`,
  comune: 'MONTESILVANO',
  ...extra,
});

test('array uguali in ordine diverso → nessuna differenza', () => {
  assert.deepEqual(diffResults([s('A'), s('B'), s('C')], [s('C'), s('A'), s('B')]), []);
  assert.deepEqual(diffResults([], []), []);
});

test('codice mancante in VarcoPA', () => {
  assert.deepEqual(diffResults([s('A'), s('B')], [s('A')]), ['B: mancante in VarcoPA']);
});

test('codice in più in VarcoPA', () => {
  assert.deepEqual(diffResults([s('A')], [s('A'), s('Z')]), ['Z: in più in VarcoPA']);
});

test('campo diverso', () => {
  assert.deepEqual(diffResults([s('A', { comune: 'PESCARA' })], [s('A')]), [
    'A.comune: legacy="PESCARA" varcopa="MONTESILVANO"',
  ]);
});

test('campo presente da una sola parte', () => {
  assert.deepEqual(diffResults([s('A', { email: 'x' })], [s('A')]), ['A.email: legacy="x" varcopa=(assente)']);
  assert.deepEqual(diffResults([s('A')], [s('A', { extra: '1' })]), ['A.extra: legacy=(assente) varcopa="1"']);
});

test('codici duplicati segnalati', () => {
  assert.deepEqual(diffResults([s('A'), s('A')], [s('A')]), ['A: duplicato nel legacy']);
});

test('risposta non array', () => {
  assert.deepEqual(diffResults({ errore: 'x' }, []), ['legacy: risposta non è un array']);
});

test('buildUrl aggiunge la query preservando quella esistente', () => {
  assert.equal(buildUrl('https://h/api/scuole.php', 'provincia=PE'), 'https://h/api/scuole.php?provincia=PE&limit=1000');
  assert.equal(buildUrl('http://h/x?k=1', 'q=a'), 'http://h/x?k=1&q=a&limit=1000');
});
