import { bordersOffStyle, getUsernameOverride, resolveBackgroundStyle, overlayRootProps, labelProps, labelScaleStyle } from '../overlayCustomization';

// MÚSICA: cola de canciones pedidas por chat (!play, con YouTube) — mismo
// criterio que Top Tap-Tap/Top Gifter (sin panel/fondo propio, alto fijo de
// 700px anclado arriba en vez de centrado, para no reubicarse en la pantalla
// al sumar una canción). El backend ya limita cuántas se muestran (ver
// musicSettings.maxQueueSize).
// La de arriba es la que suena ahora (resaltada con borde verde y la
// insignia "Sonando"); debajo, las que siguen. Todo lo decide el servidor
// (ver backend/lib/tenant/music.js): este overlay solo muestra el estado.
// Fila individual de canción — compartida entre "sonando" y las próximas,
// a propósito (mismo estilo y formato para las dos).
function MusicSongRow({ song, playing, customize, rowBg, nameOverride }) {
  return (
    <div
      className={`flex items-center gap-3 rounded-xl px-3 py-2 border ${playing ? 'shadow-[0_0_15px_rgba(34,197,94,0.35)]' : ''}`}
      style={playing ? { borderColor: '#22c55e', ...rowBg } : { borderColor: 'var(--surface-border-color)', ...rowBg }}
    >
      {song.albumArt
        ? <img alt="" src={song.albumArt} className="w-9 h-9 rounded object-cover flex-shrink-0" />
        : <span className="tkc-ovl-fill w-9 h-9 rounded flex items-center justify-center flex-shrink-0 text-sm" style={{ background: 'var(--surface-bg-alt)', ...bordersOffStyle(customize) }}>🎵</span>}
      <div className="flex-1 min-w-0">
        <p className="text-sm font-bold text-white truncate">{song.title}</p>
        <p className="text-[10px] text-gray-400 truncate">
          {song.artist}
          {song.auto && ' · automática'}
          {!song.auto && song.requestedBy && <> · pedido por <span className={nameOverride.className} style={nameOverride.cssVars}>@{song.requestedBy}</span></>}
        </p>
      </div>
      {playing && (
        <span className="text-[9px] font-black uppercase tracking-widest text-green-400 flex items-center gap-1 flex-shrink-0" style={labelScaleStyle(customize)}>
          <span className="w-1.5 h-1.5 rounded-full bg-green-400 animate-pulse" /> Sonando
        </span>
      )}
    </div>
  );
}

// Nunca queda vacío: sin nada sonando muestra "Esperando canción...". En
// pausa, la canción sigue arriba pero sin la insignia "Sonando".
export function MusicQueueOverlay({ state, customize }) {
  const nowPlaying = (state && state.nowPlaying) || null;
  const queue = (state && state.queue) || [];
  // Mismo fix que Top Tap-Tap/Top Gifter: la fila (única superficie visible
  // acá, sin marco propio) usa la personalización de fondo elegida en vez
  // de un `var(--surface-bg-alt)` fijo — la canción "Sonando" solo se
  // distingue por el borde/glow verde, no por un fondo distinto.
  const rowBg = resolveBackgroundStyle(customize, 'var(--surface-bg-alt)');
  const nameOverride = getUsernameOverride(customize);
  return (
    <div className="w-[380px] h-[700px] p-5 flex flex-col gap-3 font-sans" {...overlayRootProps(customize)}>
      <p {...labelProps(customize, 'tkc-over-scene theme-accent-text text-[10px] uppercase tracking-[0.3em] font-black text-center flex-shrink-0')}>🎵 Playlist</p>

      {nowPlaying ? (
        <MusicSongRow song={nowPlaying} playing={!nowPlaying.paused} customize={customize} rowBg={rowBg} nameOverride={nameOverride} />
      ) : (
        <div className="flex items-center gap-3 rounded-xl px-3 py-2 border" style={{ borderColor: 'var(--surface-border-color)', ...rowBg }}>
          <span className="tkc-ovl-fill w-9 h-9 rounded flex items-center justify-center flex-shrink-0 text-sm" style={{ background: 'var(--surface-bg-alt)', ...bordersOffStyle(customize) }}>🎵</span>
          <p {...labelProps(customize, 'text-xs italic text-gray-500')}>Esperando canción...</p>
        </div>
      )}

      {queue.length > 0 && (
        <>
          <p {...labelProps(customize, 'tkc-over-scene text-[9px] uppercase tracking-widest text-gray-500 font-bold flex-shrink-0')}>Siguientes:</p>
          <div className="flex flex-col gap-2 flex-1 overflow-y-auto">
            {queue.map((song) => (
              <MusicSongRow key={song.id} song={song} playing={false} customize={customize} rowBg={rowBg} nameOverride={nameOverride} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
