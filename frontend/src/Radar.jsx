import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { backendUrl, authHeaders } from './auth';
import { readStorage, writeStorage } from './safeStorage';
import { createTicker } from './ticker';
import { playRadarPing } from './sounds';
import { RARITIES, MIN_VALUES, rarityInfo, formatIncome, formatAge, filterEggs, newArrivals, normalizePrefs } from './radarModel';

const PREFS_KEY = 'tkc_radar_prefs';
const POLL_MS = 3000;

function loadPrefs() {
  try { return normalizePrefs(JSON.parse(readStorage(PREFS_KEY, 'null'))); } catch { return normalizePrefs(null); }
}

function RarityTag({ id }) {
  const info = rarityInfo(id);
  if (!info) return null;
  return (
    <span className="inline-flex items-center gap-1.5 tkc-meta">
      <span aria-hidden="true" className="w-2 h-2 rounded-full" style={{ background: info.color }} />
      {info.label}
    </span>
  );
}

function EggRow({ egg, now, canReport, onGone, onUnlock }) {
  return (
    <li className="py-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t first:border-t-0" style={{ borderColor: 'var(--surface-border-color)' }}>
      <div className="flex-1 min-w-[11rem]">
        <p className="text-sm font-bold text-white break-words">{egg.name}</p>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-0.5">
          <RarityTag id={egg.rarity} />
          <span className="tkc-meta">Visto {formatAge(now - egg.seenAt)}</span>
          {egg.scouts > 1 && <span className="tkc-meta">{egg.scouts} exploradores lo ven</span>}
        </p>
      </div>
      <span className="text-lg font-extrabold text-white tabular-nums">{formatIncome(egg.value)}</span>
      <div className="flex items-center gap-2">
        {canReport && !egg.locked && (
          <button type="button" onClick={() => onGone(egg.id)} className="theme-link">Ya no está</button>
        )}
        {egg.locked
          ? <button type="button" onClick={onUnlock} className="theme-btn-secondary theme-btn-md font-bold">Con licencia</button>
          : <a href={egg.joinUrl} aria-label={`Entrar al servidor de ${egg.name}`} className="theme-btn-primary theme-btn-md font-bold">Entrar</a>}
      </div>
    </li>
  );
}

// ─────────────────────────────────────────────
// RADAR — huevos valiosos de "Steal an Egg" (Roblox) y en qué servidor están.
// Pública: sin licencia se ven todos, pero los que pasan del tope gratis salen
// sin servidor (lo decide el backend, ver lib/radar.js). Los datos los mandan
// los exploradores de las propias licencias (backend/radar-scout).
// ─────────────────────────────────────────────
export default function Radar({ session, onEnter, onGoMembership }) {
  const [feed, setFeed] = useState(null);
  const [offline, setOffline] = useState(false);
  const [now, setNow] = useState(0); // hora del servidor: el reloj del visitante puede estar mal
  const [prefs, setPrefs] = useState(loadPrefs);
  const [notice, setNotice] = useState('');
  const [downloading, setDownloading] = useState(false);
  const seenRef = useRef(null);
  const busyRef = useRef(false);
  const prefsRef = useRef(prefs);
  useEffect(() => { prefsRef.current = prefs; writeStorage(PREFS_KEY, JSON.stringify(prefs)); }, [prefs]);
  const setPref = (patch) => setPrefs((prev) => ({ ...prev, ...patch }));

  const load = useCallback(async (isAlive) => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const res = await fetch(`${backendUrl()}/api/radar/feed`, { headers: authHeaders(), signal: AbortSignal.timeout(10000) });
      const data = await res.json();
      if (!data.success) throw new Error(data.error);
      if (!isAlive()) return;
      const fresh = filterEggs(newArrivals(seenRef.current, data.eggs), prefsRef.current);
      if (fresh.length > 0 && prefsRef.current.sound) playRadarPing();
      seenRef.current = new Set(data.eggs.map((e) => e.id));
      setFeed(data);
      setNow(data.now);
      setOffline(false);
    } catch {
      if (isAlive()) setOffline(true);
    } finally {
      busyRef.current = false;
    }
  }, []);

  // El reloj va en un Worker: con el juego al frente la pestaña queda oculta y
  // un setInterval normal acabaría avisando una vez por minuto.
  useEffect(() => {
    let alive = true;
    const isAlive = () => alive;
    seenRef.current = null; // al entrar o salir de la cuenta cambia lo que se ve: no avisar de todo
    load(isAlive);
    const stop = createTicker(() => load(isAlive), POLL_MS);
    return () => { alive = false; stop(); };
  }, [load, session?.token]);

  const eggs = useMemo(() => filterEggs(feed?.eggs || [], prefs), [feed, prefs]);
  const lockedCount = eggs.filter((e) => e.locked).length;

  const markGone = async (id) => {
    setNotice('');
    try {
      const res = await fetch(`${backendUrl()}/api/radar/gone/${encodeURIComponent(id)}`, { method: 'POST', headers: authHeaders() });
      const data = await res.json();
      if (!data.success) throw new Error(data.error);
      setFeed((prev) => (prev ? { ...prev, eggs: prev.eggs.filter((e) => e.id !== id) } : prev));
      if (!data.removed) setNotice('Gracias. Se quita para todos cuando otra persona lo confirme.');
    } catch (err) {
      setNotice(err.message || 'No se pudo avisar. Inténtalo de nuevo.');
    }
  };

  const downloadScout = async () => {
    setDownloading(true);
    setNotice('');
    try {
      const res = await fetch(`${backendUrl()}/api/radar/scout.zip`, { headers: authHeaders() });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || 'No se pudo descargar el explorador');
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = 'explorador-radar.zip';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setNotice(err.message);
    } finally {
      setDownloading(false);
    }
  };

  const toggleSound = () => {
    if (!prefs.sound) playRadarPing(); // se oye cómo suena y desbloquea el audio del navegador
    setPref({ sound: !prefs.sound });
  };

  const live = !!feed && !offline && feed.scouts > 0;
  return (
    <div className="flex-1 w-full overflow-y-auto">
      <div className="max-w-4xl mx-auto w-full px-4 sm:px-6 py-8 flex flex-col gap-6">
        <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
          <div className="flex flex-col gap-1">
            <h1 className="tkc-page-title">Radar de huevos</h1>
            <p className="text-sm text-gray-500">Los mejores huevos de Steal an Egg (Roba un Huevo) y en qué servidor están.</p>
          </div>
          <span className={`tkc-status-pill self-start sm:self-auto ${live ? 'tkc-status-live' : ''}`}>
            <span className="tkc-status-pip" aria-hidden="true" />
            {offline ? 'Sin conexión, reintentando' : !feed ? 'Conectando' : `${feed.servers} ${feed.servers === 1 ? 'servidor' : 'servidores'} en el radar`}
          </span>
        </header>

        <div className="flex flex-wrap items-end gap-3">
          <label className="flex-1 min-w-[10rem] flex flex-col gap-1.5">
            <span className="tkc-field-label">Buscar</span>
            <input value={prefs.search} onChange={(e) => setPref({ search: e.target.value })} placeholder="Nombre del huevo" className="theme-input p-2.5 text-sm w-full" />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="tkc-field-label">Rareza</span>
            <select value={prefs.rarity} onChange={(e) => setPref({ rarity: e.target.value })} className="theme-input p-2.5 text-sm">
              <option value="all">Todas</option>
              {RARITIES.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="tkc-field-label">Ingreso mínimo</span>
            <select value={prefs.min} onChange={(e) => setPref({ min: Number(e.target.value) })} className="theme-input p-2.5 text-sm">
              {MIN_VALUES.map((v) => <option key={v} value={v}>{v === 0 ? 'Cualquiera' : formatIncome(v)}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="tkc-field-label">Orden</span>
            <select value={prefs.sort} onChange={(e) => setPref({ sort: e.target.value })} className="theme-input p-2.5 text-sm">
              <option value="value">Más valiosos</option>
              <option value="recent">Más recientes</option>
            </select>
          </label>
          <button type="button" aria-pressed={prefs.sound} onClick={toggleSound} className="tkc-filter mb-1">
            {prefs.sound ? 'Sonido activado' : 'Activar sonido'}
          </button>
        </div>

        {notice && <p role="status" className="theme-notice theme-notice-info">{notice}</p>}
        {lockedCount > 0 && (
          <div className="theme-notice theme-notice-info theme-notice-roomy flex flex-wrap items-center justify-between gap-3">
            <span>Sin licencia puedes entrar a huevos de hasta {formatIncome(feed.freeMax)}. Con licencia, a todos.</span>
            <button type="button" onClick={onGoMembership} className="theme-link theme-link-info">Ver planes</button>
          </div>
        )}

        <section className="theme-surface px-5 py-2" aria-label="Huevos en el radar">
          {eggs.length > 0 ? (
            <ul>
              {eggs.map((egg) => <EggRow key={egg.id} egg={egg} now={now} canReport={!!session} onGone={markGone} onUnlock={onGoMembership} />)}
            </ul>
          ) : (
            <p className="py-10 text-center text-sm text-gray-500">
              {!feed ? (offline ? 'No se pudo conectar con el radar. Se reintenta solo.' : 'Cargando…')
                : feed.eggs.length > 0 ? 'Ningún huevo coincide con tus filtros.'
                  : feed.scouts > 0 ? 'Los exploradores no ven huevos en este momento.'
                    : 'No hay exploradores activos. Abre el tuyo para poner tu servidor en el radar.'}
            </p>
          )}
        </section>

        <section className="theme-surface p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex flex-col gap-1">
            <h2 className="tkc-section-title">Explorador para Windows</h2>
            <p className="tkc-hint">Mientras juegas, lee tu pantalla y avisa al radar qué huevos hay en tu servidor. No modifica Roblox, no pide tu cuenta y no envía capturas. Necesita Python.</p>
          </div>
          {session
            ? <button type="button" onClick={downloadScout} disabled={downloading} className="theme-btn-secondary theme-btn-md font-bold flex-shrink-0">{downloading ? 'Preparando…' : 'Descargar explorador'}</button>
            : <button type="button" onClick={onEnter} className="theme-btn-secondary theme-btn-md font-bold flex-shrink-0">Entrar para descargarlo</button>}
        </section>

        <p className="tkc-meta">«Entrar» abre Roblox. Si el servidor está lleno o ya cerró, Roblox puede llevarte a otro. Este radar no está afiliado a Roblox ni a los creadores del juego.</p>
      </div>
    </div>
  );
}
