import { useEffect, useRef, useState } from 'react';

// Reproductor oficial de YouTube (IFrame API) para la música de !play cuando
// el servidor usa MUSIC_PLAYBACK=embed (el modo por defecto, ver
// backend/lib/tenant/music.js). No se baja nada en el servidor: el video se
// carga directo de YouTube en este navegador, así que arranca al instante,
// pero YouTube puede mostrar anuncios según el video (no los controla este
// panel).
//
// Las reglas de la API de YouTube piden que el reproductor se vea (mínimo
// 200x200), por eso va en una tarjeta flotante y no escondido. El streamer
// puede cambiarla de esquina.
//
// El servidor lleva la cola; este reproductor le avisa:
//   - music_track_playing(id, segundo): empezó a sonar de verdad (tras un
//     anuncio o un corte), para que el servidor corra su reloj.
//   - music_track_ended(id): terminó, para pasar a la siguiente.
//   - music_playback_error(id, motivo): no se pudo reproducir; con
//     'embed_blocked' el dueño del video no deja insertarlo fuera de YouTube y
//     el servidor busca otra versión.

const PLAYER_SIZE = 200;
const CORNER_KEY = 'tkc-music-player-corner';

let apiPromise = null;
function loadYouTubeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (!apiPromise) {
    apiPromise = new Promise((resolve, reject) => {
      const previous = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (typeof previous === 'function') previous();
        resolve(window.YT);
      };
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.onerror = () => { apiPromise = null; reject(new Error('No se pudo cargar el reproductor de YouTube')); };
      document.head.appendChild(script);
    });
  }
  return apiPromise;
}

// Códigos de error de la IFrame API: 101/150 = el dueño no permite insertarlo.
function errorReason(code) {
  if (code === 101 || code === 150) return 'embed_blocked';
  if (code === 100) return 'not_found';
  return 'player_error';
}

function loadCorner() {
  try { return localStorage.getItem(CORNER_KEY) === 'left' ? 'left' : 'right'; } catch { return 'right'; }
}

export default function YouTubePlayer({ socket, nowPlaying, volume, enabled }) {
  const hostRef = useRef(null);
  const playerRef = useRef(null);
  const loadedTrackRef = useRef(null);
  const [ready, setReady] = useState(false);
  const [corner, setCorner] = useState(loadCorner);
  // Lo último que dijo el servidor, para los callbacks del reproductor (se
  // crean una sola vez y no ven las props nuevas).
  const latestRef = useRef({ socket, nowPlaying });
  useEffect(() => { latestRef.current = { socket, nowPlaying }; }, [socket, nowPlaying]);

  const hasTrack = Boolean(nowPlaying);
  const trackId = nowPlaying?.id ?? null;
  const paused = Boolean(nowPlaying?.paused);

  // El reproductor se crea la primera vez que hay algo que tocar y se queda.
  useEffect(() => {
    if (!enabled || !hasTrack || playerRef.current) return undefined;
    let cancelled = false;
    loadYouTubeApi().then((YT) => {
      if (cancelled || playerRef.current || !hostRef.current) return;
      const mount = document.createElement('div');
      hostRef.current.appendChild(mount);
      playerRef.current = new YT.Player(mount, {
        width: '100%',
        height: '100%',
        playerVars: { autoplay: 1, playsinline: 1, rel: 0, fs: 0, iv_load_policy: 3, disablekb: 1, origin: window.location.origin },
        events: {
          onReady: () => setReady(true),
          onStateChange: (event) => {
            const { socket: s, nowPlaying: np } = latestRef.current;
            if (!s || !np || loadedTrackRef.current !== np.id) return;
            if (event.data === YT.PlayerState.PLAYING) {
              s.emit('music_track_playing', np.id, event.target.getCurrentTime?.() || 0);
            } else if (event.data === YT.PlayerState.ENDED) {
              s.emit('music_track_ended', np.id);
            }
          },
          onError: (event) => {
            const { socket: s, nowPlaying: np } = latestRef.current;
            if (s && np) s.emit('music_playback_error', np.id, errorReason(event.data));
          },
        },
      });
    }).catch(() => {
      const { socket: s, nowPlaying: np } = latestRef.current;
      if (s && np) s.emit('music_playback_error', np.id, 'player_error');
    });
    return () => { cancelled = true; };
  }, [enabled, hasTrack]);

  useEffect(() => () => {
    try { playerRef.current?.destroy(); } catch { /* ya no estaba */ }
    playerRef.current = null;
  }, []);

  // Cambio de canción, pausa y reanudar.
  useEffect(() => {
    const player = playerRef.current;
    if (!ready || !player) return undefined;
    if (!enabled || !nowPlaying) {
      loadedTrackRef.current = null;
      player.stopVideo?.();
      return undefined;
    }
    let retryOnGesture = null;
    if (loadedTrackRef.current !== nowPlaying.id) {
      loadedTrackRef.current = nowPlaying.id;
      // Al entrar a mitad de una canción (panel recargado, overlay recién
      // abierto) se salta a donde va según el servidor.
      const elapsed = (nowPlaying.elapsedMs || 0) / 1000;
      const video = { videoId: nowPlaying.videoId, startSeconds: elapsed > 3 ? Math.floor(elapsed) : 0 };
      if (paused) player.cueVideoById(video);
      else player.loadVideoById(video);
    } else if (paused) {
      player.pauseVideo();
    } else {
      player.playVideo();
    }
    if (!paused) {
      // Si el navegador bloqueó el sonido automático (el panel no recibió
      // ningún clic todavía), arranca con la primera interacción.
      const timer = setTimeout(() => {
        const state = player.getPlayerState?.();
        if (state === -1 || state === 5) {
          retryOnGesture = () => player.playVideo();
          window.addEventListener('pointerdown', retryOnGesture, { once: true });
          window.addEventListener('keydown', retryOnGesture, { once: true });
        }
      }, 2500);
      return () => {
        clearTimeout(timer);
        if (retryOnGesture) {
          window.removeEventListener('pointerdown', retryOnGesture);
          window.removeEventListener('keydown', retryOnGesture);
        }
      };
    }
    return undefined;
    // Solo importa qué canción es y si está en pausa; el resto de nowPlaying
    // cambia en cada aviso del servidor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, enabled, trackId, paused]);

  useEffect(() => {
    const player = playerRef.current;
    if (!ready || !player) return;
    player.setVolume?.(Math.max(0, Math.min(100, volume ?? 50)));
    if ((volume ?? 50) > 0) player.unMute?.();
  }, [ready, volume]);

  const toggleCorner = () => {
    const next = corner === 'right' ? 'left' : 'right';
    setCorner(next);
    try { localStorage.setItem(CORNER_KEY, next); } catch { /* sin almacenamiento */ }
  };

  const visible = enabled && hasTrack;
  return (
    <div
      className={`fixed bottom-4 z-50 rounded-xl overflow-hidden shadow-2xl theme-surface ${corner === 'right' ? 'right-4' : 'left-4'}`}
      style={{ width: PLAYER_SIZE, display: visible ? 'block' : 'none' }}
      aria-label="Reproductor de música"
    >
      <div className="flex items-center gap-2 px-2 py-1 text-[10px]">
        <span className="flex-1 min-w-0 truncate font-bold text-white" title={nowPlaying?.title}>{nowPlaying?.title || 'Música'}</span>
        <button type="button" onClick={toggleCorner} aria-label="Cambiar de esquina" className="theme-link flex-shrink-0">⇆</button>
      </div>
      <div ref={hostRef} style={{ width: PLAYER_SIZE, height: PLAYER_SIZE }} />
    </div>
  );
}
