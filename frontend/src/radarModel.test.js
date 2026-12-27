import test from 'node:test';
import assert from 'node:assert/strict';
import { formatIncome, formatAge, filterEggs, normalizePrefs, newArrivals, DEFAULT_PREFS } from './radarModel.js';

const egg = (over) => ({ id: 'a', name: 'Huevo Dragón', value: 35e9, rarity: 'eternal', firstAt: 1, seenAt: 1, locked: false, ...over });

test('el ingreso se escribe como en el juego', () => {
  assert.equal(formatIncome(35.5e9), '$35.5B/s');
  assert.equal(formatIncome(1.2e12), '$1.2T/s');
  assert.equal(formatIncome(35), '$35/s');
  assert.equal(formatIncome(250e6), '$250M/s');
});

test('hace cuánto se vio', () => {
  assert.equal(formatAge(1000), 'ahora');
  assert.equal(formatAge(42000), 'hace 42 s');
  assert.equal(formatAge(130000), 'hace 2 min');
});

test('filtros: texto sin acentos, rareza, mínimo y orden', () => {
  const eggs = [egg({}), egg({ id: 'b', name: 'Owl Egg', value: 35, rarity: 'rare', firstAt: 9 })];
  const ids = (prefs) => filterEggs(eggs, { ...DEFAULT_PREFS, ...prefs }).map((e) => e.id);
  assert.deepEqual(ids({}), ['a', 'b']);
  assert.deepEqual(ids({ sort: 'recent' }), ['b', 'a']);
  assert.deepEqual(ids({ search: 'dragon' }), ['a']);
  assert.deepEqual(ids({ rarity: 'rare' }), ['b']);
  assert.deepEqual(ids({ min: 1e9 }), ['a']);
});

test('preferencias dañadas vuelven a lo normal', () => {
  assert.deepEqual(normalizePrefs({ rarity: 'x', min: 7, sort: 1, sound: 'si', search: 'algo' }), DEFAULT_PREFS);
  assert.deepEqual(normalizePrefs(null), DEFAULT_PREFS);
});

test('solo avisa de huevos nuevos a los que se puede entrar', () => {
  assert.deepEqual(newArrivals(null, [egg({})]), []);
  assert.deepEqual(newArrivals(new Set(['a']), [egg({}), egg({ id: 'b' }), egg({ id: 'c', locked: true })]).map((e) => e.id), ['b']);
});
