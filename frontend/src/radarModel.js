// Lógica del Radar de huevos sin DOM ni red (ver Radar.jsx y lib/radar.js del
// backend): formato de ingresos, filtros y qué huevos merecen aviso.

export const RARITIES = [
  { id: 'eternal', label: 'Eterno', color: '#A855F7' },
  { id: 'divine', label: 'Divino', color: '#F59E0B' },
  { id: 'secret', label: 'Secreto', color: '#EF4444' },
  { id: 'cosmic', label: 'Cósmico', color: '#6366F1' },
  { id: 'mythic', label: 'Mítico', color: '#EC4899' },
  { id: 'legendary', label: 'Legendario', color: '#F97316' },
  { id: 'epic', label: 'Épico', color: '#8B5CF6' },
  { id: 'rare', label: 'Raro', color: '#3B82F6' },
  { id: 'uncommon', label: 'Poco común', color: '#10B981' },
  { id: 'common', label: 'Común', color: '#6B7280' },
];
export const rarityInfo = (id) => RARITIES.find((r) => r.id === id) || null;

export const MIN_VALUES = [0, 1e6, 100e6, 1e9, 10e9, 100e9, 1e12];

const UNITS = [[1e18, 'Qi'], [1e15, 'Qa'], [1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];

// 35500000000 -> "$35.5B/s", como lo muestra el juego.
export function formatIncome(value) {
  const n = Number(value) || 0;
  const unit = UNITS.find(([size]) => n >= size);
  const shown = unit ? n / unit[0] : n;
  return `$${Number(shown.toFixed(shown >= 100 ? 0 : 1))}${unit ? unit[1] : ''}/s`;
}

export function formatAge(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return 'ahora';
  if (s < 60) return `hace ${s} s`;
  return `hace ${Math.floor(s / 60)} min`;
}

export const DEFAULT_PREFS = { search: '', rarity: 'all', min: 0, sort: 'value', sound: false };

export function normalizePrefs(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  return {
    search: '', // no se recuerda: al volver, un texto olvidado escondería huevos
    rarity: rarityInfo(p.rarity) ? p.rarity : 'all',
    min: MIN_VALUES.includes(p.min) ? p.min : 0,
    sort: p.sort === 'recent' ? 'recent' : 'value',
    sound: p.sound === true,
  };
}

const plain = (text) => String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export function filterEggs(eggs, prefs) {
  const query = plain(prefs.search).trim();
  return eggs
    .filter((e) => e.value >= prefs.min && (prefs.rarity === 'all' || e.rarity === prefs.rarity) && (!query || plain(e.name).includes(query)))
    .sort((a, b) => (prefs.sort === 'recent' ? b.firstAt - a.firstAt : b.value - a.value));
}

// Huevos que no estaban en la tanda anterior y a los que sí se puede entrar.
// En la primera (`seen` nulo) no hay aviso: sonaría por todo lo que ya estaba.
export function newArrivals(seen, eggs) {
  return seen ? eggs.filter((e) => !e.locked && !seen.has(e.id)) : [];
}
