import { useState, useEffect, useRef } from 'react';
import { HowItWorks } from './PanelHelp';
import SpotifyConnection from './SpotifyConnection';

const DEFAULT_MUSIC_SETTINGS = { enabled: true, allUsers: false, moderators: true, fanMembers: false, minFanLevel: 1, maxQueueSize: 8, volume: 50, source: 'youtube', autoplay: false };
function musicSettingsEqual(a, b) {
  return a.enabled === b.enabled && a.allUsers === b.allUsers && a.moderators === b.moderators
    && a.fanMembers === b.fanMembers && a.minFanLevel === b.minFanLevel && a.maxQueueSize === b.maxQueueSize
    && a.volume === b.volume && a.source === b.source && a.autoplay === b.autoplay;
}

const SOURCES = [
  { id: 'youtube', label: 'YouTube', description: 'Gratis y sin conectar nada. Suena en este panel.' },
  { id: 'spotify', label: 'Spotify', description: 'Con tu cuenta Premium. Suena en tu app de Spotify.' },
];

function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.round(Number(totalSeconds) || 0));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

// Mismo interruptor visual que TTS/Colorsays (WinBonusToggle) — se duplica
// en vez de compartirse porque acá no lleva label/descripción propios, se
// componen aparte (mismo criterio ya usado en el resto del proyecto).
function Toggle({ checked, onChange, label, description }) {
  return (
    <label className="theme-input flex items-center gap-3 px-4 py-3 cursor-pointer transition-opacity hover:opacity-90">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} className="sr-only peer" />
      <span aria-hidden="true" className="tkc-switch" />
      <span>
        <span className="block text-sm font-black text-white">{label}</span>
        <span className="block text-[11px] text-gray-500 mt-0.5">{description}</span>
      </span>
    </label>
  );
}

function SongRow({ song, playing, onRemove }) {
  return (
    <div className={`theme-input flex items-center gap-3 px-3 py-2 ${playing ? 'border border-green-500/60' : ''}`}>
      {song.albumArt
        ? <img alt="" loading="lazy" src={song.albumArt} className="w-9 h-9 rounded object-cover flex-shrink-0" />
        : <span aria-hidden="true" className="w-9 h-9 rounded flex items-center justify-center flex-shrink-0 text-sm theme-chip">🎵</span>}
      <div className="flex-1 min-w-0">
        <p className="text-sm font-bold text-white truncate">{song.title}</p>
        <p className="text-[10px] text-gray-500 truncate">
          {[song.artist, song.durationSec ? formatDuration(song.durationSec) : null].filter(Boolean).join(' · ')}
          {song.auto ? ' · automática' : song.requestedBy && ` · pedido por @${song.requestedBy}`}
        </p>
      </div>
      {playing && <span className="text-[10px] font-black uppercase tracking-widest text-green-400 flex-shrink-0">Sonando</span>}
      {onRemove && (
        <button type="button" onClick={onRemove} aria-label={`Quitar "${song.title}" de la cola`} className="theme-link theme-link-danger flex-shrink-0">
          Quitar
        </button>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────
// MÚSICA — !play/!skip/!revoke en el chat.
// Fuente por defecto: YouTube, incluida en todas las licencias (prueba gratis
// también) y sin conectar ninguna cuenta. El servidor busca la canción, lleva
// la cola y el reloj (ver backend/lib/tenant/music.js); el sonido lo reproduce
// este panel (ver MusicPlayer.jsx en App.jsx) o un overlay de "Cola de música"
// con &audio=1.
// Fuente opcional: Spotify (ver SpotifyConnection.jsx), para quien tenga
// Premium: las canciones se agregan a la cola real de Spotify y suenan en su
// app, no en el panel.
// `queueState`/`settingsState` llegan centralizados desde App.jsx. Los
// permisos de !play/!skip los aplica el SERVIDOR.
// ─────────────────────────────────────────────
export default function Music({ socket, queueState, settingsState, soundEnabled, spotifyOAuthResult, onOAuthResultConsumed }) {
  const [errorToast, setErrorToast] = useState(null);
  // Si se vuelve del OAuth de Spotify, la tarjeta de Spotify se muestra aunque
  // la fuente todavía sea YouTube, para que se vea el resultado. Se copia a un
  // estado propio porque App.jsx borra el resultado en cuanto se consume.
  const [cameBackFromSpotify] = useState(() => !!spotifyOAuthResult);
  const [spotifyConnected, setSpotifyConnected] = useState(false);

  useEffect(() => {
    if (!socket) return undefined;
    let timer = null;
    const onError = ({ message } = {}) => {
      setErrorToast(message || 'No se pudo completar la acción.');
      clearTimeout(timer);
      timer = setTimeout(() => setErrorToast(null), 6000);
    };
    socket.on('music_error', onError);
    return () => { socket.off('music_error', onError); clearTimeout(timer); };
  }, [socket]);

  const queue = queueState?.queue || [];
  const totalQueued = queueState?.totalQueued ?? queue.length;
  const nowPlaying = queueState?.nowPlaying || null;

  // Espejo local de los ajustes con debounce + guardia de eco (mismo patrón
  // que TTS): los sliders no saltan hacia atrás mientras el servidor confirma.
  const [localSettings, setLocalSettings] = useState(() => ({ ...DEFAULT_MUSIC_SETTINGS, ...(settingsState || {}) }));
  const emitTimeoutRef = useRef(null);
  const lastEmittedRef = useRef(null);
  // No se emite nada hasta que el usuario toca algo: si no, el primer render
  // (con los valores de fábrica) podría pisar los guardados en el servidor.
  const dirtyRef = useRef(false);

  useEffect(() => {
    if (!settingsState || emitTimeoutRef.current) return;
    setLocalSettings((current) => {
      const sent = lastEmittedRef.current;
      if (sent && !musicSettingsEqual(current, sent)) return current;
      return { ...DEFAULT_MUSIC_SETTINGS, ...settingsState };
    });
  }, [settingsState]);

  useEffect(() => {
    if (!socket || !dirtyRef.current) return undefined;
    if (emitTimeoutRef.current) clearTimeout(emitTimeoutRef.current);
    emitTimeoutRef.current = setTimeout(() => {
      socket.emit('update_music_settings', localSettings);
      lastEmittedRef.current = localSettings;
      emitTimeoutRef.current = null;
    }, 300);
    return () => { if (emitTimeoutRef.current) clearTimeout(emitTimeoutRef.current); };
  }, [socket, localSettings]);

  const settings = localSettings;
  const usesSpotify = settings.source === 'spotify';
  const update = (key, value) => {
    dirtyRef.current = true;
    setLocalSettings((current) => ({ ...current, [key]: value }));
  };

  const skip = () => socket?.emit('music_skip');
  const togglePause = () => socket?.emit(nowPlaying?.paused ? 'music_resume' : 'music_pause');
  const startQueue = () => socket?.emit('music_resume');
  const clearQueue = () => {
    if (!window.confirm('¿Vaciar la cola? También se detiene la canción que está sonando.')) return;
    socket?.emit('clear_music_queue');
  };
  const removeRequest = (id) => socket?.emit('remove_music_request', id);

  return (
    <div className="min-h-screen text-white flex flex-col items-center p-6 pt-10 font-sans flex-1 overflow-y-auto gap-6">
      <p className="theme-accent-text text-[10px] uppercase tracking-[0.3em] font-black">Música</p>

      {errorToast && (
        <div role="status" className="w-full max-w-md theme-notice theme-notice-warning theme-notice-roomy">
          {errorToast}
        </div>
      )}

      <div className="theme-surface w-full max-w-md p-6">
        <h2 className="theme-heading text-lg font-semibold mb-1">Fuente</h2>
        <p className="text-[11px] text-gray-500 mb-4">De dónde salen las canciones que pide tu chat.</p>
        <div role="radiogroup" aria-label="Fuente de la música" className="grid grid-cols-2 gap-3">
          {SOURCES.map((source) => {
            const selected = settings.source === source.id;
            return (
              <button
                key={source.id} type="button" role="radio" aria-checked={selected}
                onClick={() => { if (!selected) update('source', source.id); }}
                className={`theme-input text-left px-4 py-3 transition-opacity hover:opacity-90 ${selected ? 'border border-green-500/60' : 'opacity-70'}`}
              >
                <span className="block text-sm font-black text-white">{source.label}</span>
                <span className="block text-[11px] text-gray-500 mt-0.5">{source.description}</span>
              </button>
            );
          })}
        </div>
        {usesSpotify && !spotifyConnected && (
          <p role="status" className="theme-notice theme-notice-warning mt-4">Conecta tu cuenta de Spotify abajo: mientras no esté conectada, !play no puede agregar canciones.</p>
        )}
      </div>

      {(usesSpotify || cameBackFromSpotify) && (
        <SpotifyConnection oauthResult={spotifyOAuthResult} onOAuthResultConsumed={onOAuthResultConsumed} onConnectedChange={setSpotifyConnected} />
      )}

      {!usesSpotify && !soundEnabled && (
        <p role="status" className="w-full max-w-md theme-notice theme-notice-warning">
          El sonido de este panel está apagado (Alertas → Ajustes generales): la música solo se escuchará si tienes un overlay de "Cola de música" con &amp;audio=1.
        </p>
      )}

      <div className="theme-surface w-full max-w-md p-6">
        <div className="flex items-center justify-between gap-4 mb-4">
          <div>
            <h2 className="theme-heading text-lg font-semibold">Comandos del chat</h2>
            <p className="text-[11px] text-gray-500 mt-1">
              <code className="theme-chip px-1.5 py-0.5 rounded text-[10px]">!play nombre de la canción</code>,{' '}
              <code className="theme-chip px-1.5 py-0.5 rounded text-[10px]">!skip</code> (salta a la siguiente) y{' '}
              <code className="theme-chip px-1.5 py-0.5 rounded text-[10px]">!revoke</code> (cada quien saca sus propios pedidos, y si está sonando uno suyo, se salta).
            </p>
          </div>
          <button
            type="button"
            onClick={() => update('enabled', !settings.enabled)}
            className={`font-black tracking-widest transition-opacity flex-shrink-0 theme-btn-md ${settings.enabled ? 'bg-red-950/70 border border-red-700/60 text-red-300 rounded-xl' : 'theme-btn-primary'}`}
          >
            {settings.enabled ? 'DESACTIVAR' : 'ACTIVAR'}
          </button>
        </div>

        <HowItWorks storageKey="music">
          {usesSpotify ? (
            <>
              <p>Tu chat pide canciones con <code className="theme-chip px-1 py-0.5 rounded text-[10px]">!play nombre</code>: se buscan en Spotify y se agregan a la cola de tu cuenta.</p>
              <p>Necesitas <span className="font-bold text-white">Spotify Premium</span> y tener Spotify <span className="font-bold text-white">abierto y sonando</span> en algún dispositivo mientras transmites. La música suena ahí, no en este panel.</p>
            </>
          ) : (
            <>
              <p>Tu chat pide canciones con <code className="theme-chip px-1 py-0.5 rounded text-[10px]">!play nombre</code>: se buscan en YouTube y suenan en orden, sin conectar ninguna cuenta.</p>
              <p>La música suena en <span className="font-bold text-white">este panel</span>, en un reproductor pequeño de YouTube en una esquina (puedes cambiarlo de lado con ⇆): déjalo abierto mientras transmites. YouTube puede mostrar algún anuncio de vez en cuando; eso lo decide YouTube según el video. Si OBS está en otra computadora, agrega <code className="theme-chip px-1 py-0.5 rounded text-[10px]">&amp;audio=1</code> a la URL del overlay "Cola de música" y apaga el sonido del panel.</p>
              <p>Con la <span className="font-bold text-white">reproducción automática</span>, cuando se acaba la cola siguen sonando canciones parecidas a la última.</p>
              <p>Cada persona puede tener hasta 3 canciones en espera. Las de más de 10 minutos y los directos se ignoran.</p>
            </>
          )}
        </HowItWorks>

        {settings.enabled && !settings.allUsers && !settings.moderators && !settings.fanMembers && (
          <p role="status" className="theme-notice theme-notice-warning mb-3">Ahora mismo nadie del chat puede pedir canciones: activa al menos una opción de abajo.</p>
        )}

        <div className={`space-y-3 transition-opacity ${settings.enabled ? '' : 'opacity-40 pointer-events-none'}`}>
          <Toggle checked={settings.allUsers} onChange={(v) => update('allUsers', v)} label="Todos los usuarios" description="Cualquiera del chat puede pedir canciones; anula los filtros de abajo." />
          <Toggle checked={settings.moderators} onChange={(v) => update('moderators', v)} label="Moderadores" description="Permite a los moderadores del creador." />
          <Toggle checked={settings.fanMembers} onChange={(v) => update('fanMembers', v)} label="Nivel específico" description="Aplica el nivel mínimo seleccionado abajo." />
        </div>

        {!usesSpotify && (
          <div className="mt-3">
            <Toggle checked={settings.autoplay} onChange={(v) => update('autoplay', v)} label="Reproducción automática" description="Cuando se acaba la cola, sigue con canciones parecidas a la última que sonó." />
          </div>
        )}

        <label className={`block mt-4 ${settings.enabled && settings.fanMembers && !settings.allUsers ? '' : 'opacity-45 pointer-events-none'}`}>
          <span className="theme-label block text-[10px] uppercase tracking-widest font-black mb-2">Nivel mínimo</span>
          <div className="flex items-center gap-4">
            <input type="range" min="1" max="50" value={settings.minFanLevel} onChange={(event) => update('minFanLevel', Number(event.target.value))} className="flex-1" />
            <span className="theme-chip w-14 text-center font-bold px-2 py-1.5 rounded text-xs flex-shrink-0">{settings.minFanLevel}</span>
          </div>
        </label>

        <label className="block mt-4">
          <span className="theme-label block text-[10px] uppercase tracking-widest font-black mb-2">Máximo de canciones en el overlay</span>
          <div className="flex items-center gap-4">
            <input type="range" min="1" max="20" value={settings.maxQueueSize} onChange={(event) => update('maxQueueSize', Number(event.target.value))} className="flex-1" />
            <span className="theme-chip w-14 text-center font-bold px-2 py-1.5 rounded text-xs flex-shrink-0">{settings.maxQueueSize}</span>
          </div>
          <p className="text-[10px] text-gray-500 mt-1">No limita cuántas se pueden pedir, solo cuántas se muestran a la vez en el overlay.</p>
        </label>
      </div>

      <div className="theme-surface w-full max-w-md p-6">
        <h2 className="theme-heading text-lg font-semibold mb-4">Sonando ahora</h2>
        {nowPlaying ? (
          <>
            <SongRow song={nowPlaying} playing={!nowPlaying.paused} />
            <div className="flex gap-3 mt-4">
              <button type="button" onClick={togglePause} className="theme-btn-primary theme-btn-md flex-1 font-bold tracking-wide">
                {nowPlaying.paused ? 'Reanudar' : 'Pausar'}
              </button>
              <button type="button" onClick={skip} className="theme-btn-md flex-1 font-bold tracking-wide theme-input">
                Saltar
              </button>
            </div>
          </>
        ) : queue.length > 0 ? (
          <>
            <p className="text-gray-500 text-xs mb-3">Hay canciones en la cola, pero ninguna está sonando.</p>
            <button type="button" onClick={startQueue} className="theme-btn-primary theme-btn-md w-full font-bold tracking-wide">Reproducir la cola</button>
          </>
        ) : (
          <p className="text-gray-600 text-xs italic">{usesSpotify ? 'Nada sonando en Spotify en este momento.' : settings.autoplay ? 'Nada sonando. La primera canción que pidan con !play empieza sola, y después sigue la reproducción automática.' : 'Nada sonando. La primera canción que pidan con !play empieza sola.'}</p>
        )}

        <label className="block mt-5">
          <span className="theme-label block text-[10px] uppercase tracking-widest font-black mb-2">Volumen</span>
          <div className="flex items-center gap-4">
            <input type="range" min="0" max="100" value={settings.volume} onChange={(event) => update('volume', Number(event.target.value))} className="flex-1" />
            <span className="theme-chip w-14 text-center font-bold px-2 py-1.5 rounded text-xs flex-shrink-0">{settings.volume}%</span>
          </div>
          {usesSpotify && <p className="text-[10px] text-gray-500 mt-1">Controla el volumen del dispositivo donde está sonando Spotify.</p>}
        </label>
      </div>

      <div className="theme-surface w-full max-w-md p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="theme-heading text-lg font-semibold">En la cola{totalQueued > 0 ? ` (${totalQueued})` : ''}</h2>
          {(queue.length > 0 || nowPlaying) && (
            <button type="button" onClick={clearQueue} className="theme-link theme-link-danger">Vaciar</button>
          )}
        </div>
        {queue.length > 0 ? (
          <div className="flex flex-col gap-2">
            {queue.map((song) => <SongRow key={song.id} song={song} onRemove={() => removeRequest(song.id)} />)}
            {totalQueued > queue.length && (
              <p className="text-[10px] text-gray-500">Y {totalQueued - queue.length} más (el overlay muestra hasta {settings.maxQueueSize}).</p>
            )}
          </div>
        ) : (
          <p className="text-gray-600 text-xs italic">Todavía nadie pidió nada...</p>
        )}
      </div>
    </div>
  );
}
