import { useEffect, useRef } from 'react';
import YouTubePlayer from './YouTubePlayer';
import { backendUrl } from './auth';
import { routeToSink } from './alertMonitor';

// Reproductor de la música de !play (sin interfaz: solo un <audio>).
//
// El servidor decide qué suena, desde cuándo y si está en pausa (ver
// backend/lib/tenant/music.js); este componente solo lo sigue. Mismo criterio
// que el resto del sonido (ver overlayAudio.js): lo monta el PANEL, y un
// overlay de "Cola de música" con &audio=1 lo monta en lugar del panel.
//
// `state` es el último music_queue_update: nowPlaying trae `streamPath` (la
// URL del audio con su pase), `elapsedMs` (por dónde iba al enviarlo) y
// `paused`; `volume` va de 0 a 100.

// Desfase tolerado entre lo que dice el servidor y lo que suena aquí antes de
// adelantar o atrasar el audio (más chico se notan saltos por la latencia).
const MAX_DRIFT_SECONDS = 4;

function ServerAudioPlayer({ socket, state, enabled, sinkId = '' }) {
  const audioRef = useRef(null);
  // Por dónde iba la canción según el servidor, y en qué momento de este
  // navegador llegó ese dato (para no depender de que los relojes coincidan).
  const anchorRef = useRef({ elapsedMs: 0, at: 0 });
  // Con Spotify como fuente (ver Music.jsx) la canción suena en la app de
  // Spotify del streamer: llega sin `streamPath` y aquí no hay nada que tocar.
  const nowPlaying = state?.nowPlaying?.streamPath ? state.nowPlaying : null;
  const volume = state?.volume ?? 50;

  useEffect(() => {
    const audio = new Audio();
    audio.preload = 'auto';
    audioRef.current = audio;
    return () => {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      audioRef.current = null;
    };
  }, []);

  useEffect(() => { routeToSink(audioRef.current, sinkId); }, [sinkId]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = Math.max(0, Math.min(1, volume / 100));
  }, [volume]);

  // Si el audio no carga (YouTube lo bloqueó, la URL venció), se avisa al
  // servidor para que pase a la siguiente. El servidor ignora el aviso si esa
  // canción ya no es la que suena (p. ej. si otro reproductor avisó antes).
  const trackId = nowPlaying?.id ?? null;
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !socket || trackId === null || !enabled) return undefined;
    const onError = () => socket.emit('music_playback_error', trackId);
    audio.addEventListener('error', onError);
    return () => audio.removeEventListener('error', onError);
  }, [socket, trackId, enabled]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return undefined;
    if (!enabled || !nowPlaying) {
      audio.pause();
      if (!nowPlaying && audio.getAttribute('src')) {
        audio.removeAttribute('src');
        audio.load();
      }
      return undefined;
    }

    anchorRef.current = { elapsedMs: nowPlaying.elapsedMs || 0, at: Date.now() };
    const expectedSeconds = () => {
      const { elapsedMs, at } = anchorRef.current;
      return (elapsedMs + (nowPlaying.paused ? 0 : Date.now() - at)) / 1000;
    };

    let retryOnGesture = null;
    const play = () => {
      audio.play().catch((err) => {
        // Política de autoplay: el panel todavía no recibió ningún clic (ver
        // AudioUnlockBanner). Se reintenta con la primera interacción.
        if (err?.name !== 'NotAllowedError' || retryOnGesture) return;
        retryOnGesture = () => { retryOnGesture = null; audio.play().catch(() => {}); };
        window.addEventListener('pointerdown', retryOnGesture, { once: true });
        window.addEventListener('keydown', retryOnGesture, { once: true });
      });
    };

    const src = `${backendUrl()}${nowPlaying.streamPath}`;
    let onMetadata = null;
    if (audio.getAttribute('src') !== src) {
      audio.src = src;
      // Al entrar a mitad de una canción (panel recargado, overlay recién
      // abierto) se salta a donde va; al empezar una nueva, desde el inicio.
      onMetadata = () => {
        const target = expectedSeconds();
        if (target > 1) audio.currentTime = target;
      };
      audio.addEventListener('loadedmetadata', onMetadata, { once: true });
    } else if (Math.abs(audio.currentTime - expectedSeconds()) > MAX_DRIFT_SECONDS && audio.readyState >= 1) {
      audio.currentTime = expectedSeconds();
    }

    if (nowPlaying.paused) audio.pause();
    else play();

    return () => {
      if (onMetadata) audio.removeEventListener('loadedmetadata', onMetadata);
      if (retryOnGesture) {
        window.removeEventListener('pointerdown', retryOnGesture);
        window.removeEventListener('keydown', retryOnGesture);
      }
    };
  }, [enabled, nowPlaying]);

  return null;
}

// Cada canción dice cómo se reproduce (ver backend/lib/tenant/music.js):
// `player: 'embed'` con el reproductor oficial de YouTube (YouTubePlayer.jsx)
// o con `streamPath` por el audio que sirve el servidor. Con Spotify como
// fuente no hay nada que tocar aquí: suena en la app de Spotify.
export default function MusicPlayer({ socket, state, enabled, sinkId = '' }) {
  const youtube = state?.source !== 'spotify';
  const embedTrack = youtube && state?.nowPlaying?.player === 'embed' ? state.nowPlaying : null;
  return (
    <>
      <ServerAudioPlayer socket={socket} state={youtube ? state : null} enabled={enabled} sinkId={sinkId} />
      <YouTubePlayer socket={socket} nowPlaying={embedTrack} volume={state?.volume} enabled={enabled} />
    </>
  );
}
