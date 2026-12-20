// Cola de canciones de !play (YouTube, ver youtubeMusic.js): la parte pura,
// sin timers ni sockets, para poder probarla sola. El tenant (ver
// lib/tenant/music.js) guarda el estado y decide cuándo llamar a cada cosa.
//
// A diferencia de Spotify, ahora la reproducción es NUESTRA: el servidor sabe
// qué suena, desde cuándo y cuánto dura, y el panel (o el overlay con
// &audio=1) solo reproduce lo que el servidor dice. Por eso ya no hace falta
// leer una cola ajena ni adivinar cuándo terminó una canción.

// Cuántas canciones próximas se muestran en el overlay por defecto
// (configurable por el streamer, ver musicSettings.maxQueueSize).
const MUSIC_QUEUE_DISPLAY_SIZE_DEFAULT = 8;
// Tope de canciones en espera: más que esto es spam, no una playlist.
const MUSIC_QUEUE_INTERNAL_CAP = 50;
// Pedidos en espera que puede tener una misma persona a la vez.
const MAX_PENDING_PER_USER = 3;
// Margen al final de cada canción antes de pasar a la siguiente: el audio
// tarda un poco en arrancar en el navegador y no conviene cortarle el final.
const END_GRACE_MS = 1500;

function createMusicRequest({ id, song, username, now = Date.now() }) {
    return {
        id,
        videoId: song.videoId,
        title: song.title,
        artist: song.artist || '',
        albumArt: song.albumArt || '',
        durationSec: Number(song.durationSec) || 0,
        requestedBy: username,
        addedAt: now,
    };
}

// Lo que ven el panel y el overlay de cada pedido (sin campos internos).
function publicMusicRequest(request) {
    return {
        id: request.id,
        videoId: request.videoId,
        title: request.title,
        artist: request.artist,
        albumArt: request.albumArt,
        durationSec: request.durationSec,
        requestedBy: request.requestedBy,
        auto: Boolean(request.auto),
    };
}

// Arranca `request` como la canción que suena ahora.
function startTrack(request, { now = Date.now(), streamToken }) {
    return { ...request, startedAt: now, paused: false, pausedElapsedMs: 0, streamToken };
}

// Cuánto lleva sonando (en pausa, lo que llevaba al pausar).
function elapsedMs(nowPlaying, now = Date.now()) {
    if (!nowPlaying) return 0;
    if (nowPlaying.paused) return nowPlaying.pausedElapsedMs;
    return Math.max(0, now - nowPlaying.startedAt);
}

// Cuánto falta para pasar a la siguiente (incluye el margen del final).
function remainingMs(nowPlaying, now = Date.now()) {
    if (!nowPlaying) return 0;
    return Math.max(0, nowPlaying.durationSec * 1000 + END_GRACE_MS - elapsedMs(nowPlaying, now));
}

function pauseTrack(nowPlaying, now = Date.now()) {
    if (!nowPlaying || nowPlaying.paused) return nowPlaying;
    return { ...nowPlaying, paused: true, pausedElapsedMs: elapsedMs(nowPlaying, now) };
}

// Al reanudar se corre `startedAt` para que el avance siga donde quedó.
function resumeTrack(nowPlaying, now = Date.now()) {
    if (!nowPlaying || !nowPlaying.paused) return nowPlaying;
    return { ...nowPlaying, paused: false, startedAt: now - nowPlaying.pausedElapsedMs, pausedElapsedMs: 0 };
}

// Por qué no se acepta un pedido nuevo de `username`, o null si se acepta.
// Se mira ANTES de buscar en YouTube para no gastar una búsqueda en vano.
function requestLimitError({ queue, username }) {
    if (queue.length >= MUSIC_QUEUE_INTERNAL_CAP) return 'queue_full';
    if (queue.filter((r) => r.requestedBy === username).length >= MAX_PENDING_PER_USER) return 'user_limit';
    return null;
}

// ¿La canción ya suena o ya está en la cola? (Se mira después de buscar,
// cuando se sabe qué video es.)
function isAlreadyQueued({ queue, nowPlaying, videoId }) {
    return (nowPlaying && nowPlaying.videoId === videoId) || queue.some((r) => r.videoId === videoId);
}

module.exports = {
    MUSIC_QUEUE_DISPLAY_SIZE_DEFAULT,
    MUSIC_QUEUE_INTERNAL_CAP,
    MAX_PENDING_PER_USER,
    END_GRACE_MS,
    createMusicRequest,
    publicMusicRequest,
    startTrack,
    elapsedMs,
    remainingMs,
    pauseTrack,
    resumeTrack,
    requestLimitError,
    isAlreadyQueued,
};
