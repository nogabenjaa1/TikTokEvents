// Música: !play/!skip/!revoke del chat con YouTube (ver youtubeMusic.js) y
// la cola que reproduce el panel (o el overlay con &audio=1).
// Métodos de Tenant (se agregan a su prototipo en tenant.js).
//
// Disponible para TODAS las licencias, prueba gratis incluida. La fuente
// (`musicSettings.source`) es YouTube por defecto; quien tenga Spotify
// Premium puede elegir Spotify en la pestaña Música y entonces los comandos y
// los botones del panel pasan a lib/tenant/spotify.js.
//
// El servidor es el dueño de la cola: decide qué suena y cuándo pasa a la
// siguiente. Dos formas de reproducir (MUSIC_PLAYBACK):
//   - "embed" (por defecto): el reproductor oficial de YouTube (IFrame API)
//     en el panel o el overlay. No se baja nada en el servidor, arranca al
//     instante, pero YouTube puede meter anuncios (los decide él según el
//     video). Como un anuncio corre el final, el reproductor avisa cuándo
//     empezó de verdad (music_track_playing) y cuándo terminó
//     (music_track_ended); el timer del servidor queda de red de seguridad.
//   - "server": yt-dlp baja el audio y /api/music/stream lo sirve (sin
//     anuncios, pero tarda en arrancar y gasta ancho de banda del servidor).
// Con la cola vacía, la reproducción automática (musicSettings.autoplay)
// sigue con la "radio" de YouTube Music a partir de la última que sonó.
const db = require('../../db');
const auth = require('../../auth');
const youtubeMusic = require('../../youtubeMusic');
const {
    MUSIC_QUEUE_DISPLAY_SIZE_DEFAULT,
    createMusicRequest,
    publicMusicRequest,
    startTrack,
    elapsedMs,
    remainingMs,
    pauseTrack,
    resumeTrack,
    requestLimitError,
    isAlreadyQueued,
} = require('../musicQueue');

const DEFAULT_VOLUME = 50;
const MUSIC_SOURCES = ['youtube', 'spotify'];
// Cuántas de las últimas que sonaron no se repiten en la reproducción automática.
const MUSIC_HISTORY_MAX = 50;
// Con el reproductor de YouTube, margen extra del timer de seguridad por si un
// anuncio corrió la canción y ningún reproductor avisó que terminó.
const EMBED_SAFETY_MS = 90 * 1000;

function playbackMode() {
    return String(process.env.MUSIC_PLAYBACK || '').trim().toLowerCase() === 'server' ? 'server' : 'embed';
}

// Ajustes guardados o recibidos del panel, siempre dentro de rango. `current`
// da los valores para lo que no venga (mismo criterio que antes con Spotify).
function sanitizeMusicSettings(raw, current) {
    const s = raw || {};
    return {
        enabled: s.enabled !== undefined ? Boolean(s.enabled) : current.enabled,
        allUsers: s.allUsers !== undefined ? Boolean(s.allUsers) : current.allUsers,
        moderators: s.moderators !== undefined ? Boolean(s.moderators) : current.moderators,
        fanMembers: s.fanMembers !== undefined ? Boolean(s.fanMembers) : current.fanMembers,
        minFanLevel: Math.max(1, Math.min(50, Number(s.minFanLevel) || current.minFanLevel || 1)),
        maxQueueSize: Math.max(1, Math.min(20, Number(s.maxQueueSize) || current.maxQueueSize || MUSIC_QUEUE_DISPLAY_SIZE_DEFAULT)),
        volume: s.volume !== undefined
            ? Math.max(0, Math.min(100, Math.round(Number(s.volume) || 0)))
            : (current.volume ?? DEFAULT_VOLUME),
        source: MUSIC_SOURCES.includes(s.source) ? s.source : (MUSIC_SOURCES.includes(current.source) ? current.source : 'youtube'),
        autoplay: s.autoplay !== undefined ? Boolean(s.autoplay) : Boolean(current.autoplay),
    };
}

function defaultMusicSettings() {
    return {
        enabled: true, allUsers: false, moderators: true, fanMembers: false, minFanLevel: 1,
        maxQueueSize: MUSIC_QUEUE_DISPLAY_SIZE_DEFAULT, volume: DEFAULT_VOLUME, source: 'youtube', autoplay: false,
    };
}

module.exports = {
    sanitizeMusicSettings,
    defaultMusicSettings,
    playbackMode,

    // Estado inicial (lo llama el constructor de Tenant). `queue`: pedidos en
    // espera, en orden. `nowPlaying`: lo que suena (con startedAt/paused y el
    // pase para el audio) o null. `musicTimer`: el paso a la siguiente.
    // `musicGen` invalida un arranque en curso si mientras tanto se saltó o
    // se vació la cola (resolver el audio tarda un par de segundos).
    initMusicState() {
        this.musicState = { queue: [], nowPlaying: null };
        this.musicCounter = 0;
        this.musicTimer = null;
        this.musicGen = 0;
        this.musicStarting = false;
        this.musicSettings = defaultMusicSettings();
        // Las últimas que sonaron (videoId), la más reciente al final.
        this.musicHistory = [];
    },

    // Lo que reciben el panel y los overlays. `serverNow` va con el avance
    // para que cada reproductor calcule por dónde va sin depender de que su
    // reloj coincida con el del servidor.
    getMusicPublicState() {
        if (this.usesSpotify?.()) return this.getSpotifyQueuePublicState();
        const np = this.musicState.nowPlaying;
        return {
            source: 'youtube',
            nowPlaying: np ? {
                ...publicMusicRequest(np),
                player: np.streamToken ? 'server' : 'embed',
                ...(np.streamToken ? { streamPath: `/api/music/stream/${encodeURIComponent(np.streamToken)}` } : {}),
                paused: np.paused,
                elapsedMs: elapsedMs(np),
                serverNow: Date.now(),
            } : null,
            queue: this.musicState.queue.slice(0, this.musicSettings.maxQueueSize || MUSIC_QUEUE_DISPLAY_SIZE_DEFAULT).map(publicMusicRequest),
            totalQueued: this.musicState.queue.length,
            volume: this.musicSettings.volume,
        };
    },

    getMusicSettingsPublicState() {
        return { ...this.musicSettings };
    },

    broadcastMusicState() {
        this.broadcast.emit('music_queue_update', this.getMusicPublicState());
    },

    // Aviso al PANEL (nunca al chat): el streamer decide si lo comenta.
    musicNotice(message) {
        this.broadcast.emit('music_error', { message });
    },

    // Mismo criterio que TTS (allUsers anula todo lo demás; moderators y
    // fanMembers+minFanLevel se combinan con OR).
    isAuthorizedForMusicCommands(data, identity) {
        const s = this.musicSettings;
        if (s.allUsers) return true;
        if (s.moderators && Boolean(data.isModerator || identity.isModeratorOfAnchor)) return true;
        if (s.fanMembers) {
            const fanLevel = Math.max(0, Number(data.teamMemberLevel) || Number(data.user?.fansClubInfo?.fansLevel) || 0);
            if (fanLevel >= s.minFanLevel) return true;
        }
        return false;
    },

    // Único punto de entrada para los comandos del chat. Se loguea cada
    // rechazo: el motivo más común de "!play no hace nada" es un permiso que
    // lo rechaza en silencio (a propósito, para no ensuciar el chat).
    processPlayCommand(comment, data, identity) {
        const username = data.uniqueId;
        if (!/^!(play|skip|revoke)\b/i.test(comment)) return;

        if (!this.musicSettings.enabled) {
            console.log(`[${this.logId}] [MÚSICA] "${comment}" de @${username} ignorado — el comando está DESACTIVADO en el panel.`);
            return;
        }
        if (!username) return;

        // Con Spotify como fuente, los mismos comandos van a la cola real
        // del streamer (ver lib/tenant/spotify.js).
        if (this.usesSpotify?.()) {
            this.processSpotifyCommand(comment, data, identity);
            return;
        }

        if (/^!skip\s*$/i.test(comment)) {
            if (!this.isAuthorizedForMusicCommands(data, identity)) {
                console.log(`[${this.logId}] [MÚSICA] !skip de @${username} RECHAZADO — no cumple los permisos configurados.`);
                return;
            }
            if (!this.musicState.nowPlaying) return;
            console.log(`[${this.logId}] [MÚSICA] !skip de @${username} — saltando "${this.musicState.nowPlaying.title}".`);
            this.playNextSong();
            return;
        }

        // Sin permisos a propósito: cada quien solo puede sacar lo suyo.
        if (/^!revoke\s*$/i.test(comment)) {
            this.revokeMusicRequests(username);
            return;
        }

        const match = /^!play\s+(.+)/i.exec(comment);
        const query = match ? match[1].trim().slice(0, 200) : '';
        if (!query) return;
        if (!this.isAuthorizedForMusicCommands(data, identity)) {
            console.log(`[${this.logId}] [MÚSICA] !play "${query}" de @${username} RECHAZADO — no cumple los permisos configurados.`);
            return;
        }
        this.requestSong(username, query).catch((err) => {
            console.error(`[${this.logId}] [MÚSICA] Error inesperado en !play de @${username}:`, err.message);
        });
    },

    async requestSong(username, query) {
        const limit = requestLimitError({ queue: this.musicState.queue, username });
        if (limit === 'queue_full') {
            this.musicNotice(`La cola está llena: se ignoró el pedido de @${username}.`);
            return;
        }
        if (limit === 'user_limit') {
            console.log(`[${this.logId}] [MÚSICA] !play de @${username} ignorado — ya tiene el máximo de pedidos en espera.`);
            return;
        }

        console.log(`[${this.logId}] [MÚSICA] !play "${query}" de @${username} — buscando en YouTube...`);
        let song;
        try {
            song = await youtubeMusic.searchSong(query, { embeddableOnly: playbackMode() === 'embed' });
        } catch (err) {
            console.error(`[${this.logId}] [MÚSICA] Búsqueda de "${query}" falló:`, err.message);
            this.musicNotice('No se pudo buscar en YouTube en este momento. Intenta de nuevo en un rato.');
            return;
        }
        if (!song) {
            this.musicNotice(`@${username} pidió "${query}": no se encontró ninguna canción.`);
            return;
        }
        if (isAlreadyQueued({ queue: this.musicState.queue, nowPlaying: this.musicState.nowPlaying, videoId: song.videoId })) {
            console.log(`[${this.logId}] [MÚSICA] "${song.title}" (pedida por @${username}) ya está en la cola.`);
            return;
        }
        // Mientras se buscaba pudo llenarse la cola o llegar otro pedido suyo.
        if (requestLimitError({ queue: this.musicState.queue, username })) return;

        console.log(`[${this.logId}] [MÚSICA] Encontrado: "${song.title}" (${song.artist}) — a la cola.`);
        this.musicState.queue.push(createMusicRequest({ id: ++this.musicCounter, song, username }));
        if (!this.musicState.nowPlaying && !this.musicStarting) {
            await this.playNextSong();
        } else {
            this.broadcastMusicState();
        }
    },

    clearMusicTimer() {
        if (this.musicTimer) {
            clearTimeout(this.musicTimer);
            this.musicTimer = null;
        }
    },

    scheduleMusicAdvance() {
        this.clearMusicTimer();
        const np = this.musicState.nowPlaying;
        if (!np || np.paused) return;
        const safety = np.streamToken ? 0 : EMBED_SAFETY_MS;
        this.musicTimer = setTimeout(() => {
            this.musicTimer = null;
            this.playNextSong().catch((err) => console.error(`[${this.logId}] [MÚSICA] No se pudo pasar a la siguiente:`, err.message));
        }, remainingMs(np) + safety);
        if (this.musicTimer.unref) this.musicTimer.unref();
    },

    // Pasa a la siguiente de la cola (o a nada). Con el audio servido por el
    // servidor, antes de anunciarla se comprueba que se pueda bajar: si
    // YouTube no la deja, se avisa y se prueba con la que sigue. Con el
    // reproductor de YouTube se anuncia al instante (si el video no se puede
    // insertar, el reproductor avisa con music_playback_error).
    async playNextSong() {
        this.clearMusicTimer();
        const gen = ++this.musicGen;
        this.musicState.nowPlaying = null;
        this.musicStarting = false;
        const mode = playbackMode();
        let autoTried = false;

        for (;;) {
            if (!this.musicState.queue.length) {
                if (autoTried) break;
                autoTried = true;
                const queued = await this.queueAutoplaySong(gen);
                if (gen !== this.musicGen) return;
                if (!queued) break;
            }
            const next = this.musicState.queue.shift();
            let streamToken;
            if (mode === 'server') {
                this.musicStarting = true;
                this.broadcastMusicState();
                try {
                    await youtubeMusic.resolveAudioUrl(next.videoId);
                } catch (err) {
                    if (gen !== this.musicGen) return; // se saltó o se vació mientras tanto
                    console.error(`[${this.logId}] [MÚSICA] "${next.title}" no se puede reproducir:`, err.message);
                    this.musicNotice(`"${next.title}" no se pudo reproducir desde YouTube: se pasa a la siguiente.`);
                    continue;
                }
                if (gen !== this.musicGen) return;
                streamToken = auth.signMusicStreamToken(this.licenseId, next.videoId);
            }
            this.musicStarting = false;
            this.musicState.nowPlaying = startTrack(next, { streamToken });
            this.rememberPlayed(next.videoId);
            console.log(`[${this.logId}] [MÚSICA] Sonando: "${next.title}" (${next.auto ? 'automática' : `pedida por @${next.requestedBy}`}).`);
            this.scheduleMusicAdvance();
            this.broadcastMusicState();
            // Con el audio por el servidor, la siguiente se va bajando ya para
            // que arranque sin espera.
            if (mode === 'server' && this.musicState.queue[0]) {
                youtubeMusic.resolveAudioUrl(this.musicState.queue[0].videoId).catch(() => {});
            }
            return;
        }
        this.musicStarting = false;
        this.broadcastMusicState();
    },

    rememberPlayed(videoId) {
        this.musicHistory = [...this.musicHistory.filter((id) => id !== videoId), videoId].slice(-MUSIC_HISTORY_MAX);
    },

    // Reproducción automática: con la cola vacía, agrega una parecida a la
    // última que sonó. true si agregó una.
    async queueAutoplaySong(gen) {
        const last = this.musicHistory[this.musicHistory.length - 1];
        if (!this.musicSettings.autoplay || !last || this.usesSpotify?.()) return false;
        this.musicStarting = true;
        this.broadcastMusicState();
        let song = null;
        try {
            song = await youtubeMusic.relatedSong(last, this.musicHistory, { embeddableOnly: playbackMode() === 'embed' });
        } catch (err) {
            console.error(`[${this.logId}] [MÚSICA] Reproducción automática:`, err.message);
        }
        this.musicStarting = false;
        if (gen !== this.musicGen || !song || this.musicState.queue.length) return Boolean(song && this.musicState.queue.length);
        const request = createMusicRequest({ id: ++this.musicCounter, song, username: '' });
        request.auto = true;
        this.musicState.queue.push(request);
        return true;
    },

    // El reproductor de YouTube no puede insertar este video (el dueño lo
    // prohibió fuera de YouTube): se busca otra versión de la misma canción
    // una sola vez antes de pasar a la siguiente.
    async replaceBlockedTrack(np) {
        const gen = this.musicGen;
        let alt = null;
        try {
            alt = await youtubeMusic.searchSong(`${np.title} ${np.artist}`.trim(), { exclude: [np.videoId], videosOnly: true, embeddableOnly: true });
        } catch (err) {
            console.error(`[${this.logId}] [MÚSICA] No se encontró otra versión de "${np.title}":`, err.message);
        }
        if (gen !== this.musicGen || this.musicState.nowPlaying?.id !== np.id) return;
        if (!alt) {
            this.musicNotice(`"${np.title}" no se puede reproducir fuera de YouTube: se pasa a la siguiente.`);
            this.playNextSong().catch(() => {});
            return;
        }
        console.log(`[${this.logId}] [MÚSICA] "${np.title}" no se puede insertar; se usa otra versión: "${alt.title}" (${alt.artist}).`);
        const request = { ...createMusicRequest({ id: ++this.musicCounter, song: alt, username: np.requestedBy }), auto: np.auto, altTried: true };
        this.musicState.nowPlaying = startTrack(request, {});
        this.rememberPlayed(alt.videoId);
        this.scheduleMusicAdvance();
        this.broadcastMusicState();
    },

    // Saca los pedidos de `username` que todavía no suenan y, si la que suena
    // es suya, la salta: ahora la cola es nuestra y sí se puede cancelar.
    revokeMusicRequests(username) {
        const before = this.musicState.queue.length;
        this.musicState.queue = this.musicState.queue.filter((r) => r.requestedBy !== username);
        if (this.musicState.nowPlaying?.requestedBy === username) {
            console.log(`[${this.logId}] [MÚSICA] !revoke de @${username} — se salta su canción y se sacan sus pedidos.`);
            this.playNextSong().catch(() => {});
            return;
        }
        if (this.musicState.queue.length !== before) {
            console.log(`[${this.logId}] [MÚSICA] !revoke de @${username} — se sacaron ${before - this.musicState.queue.length} pedido(s).`);
            this.broadcastMusicState();
        }
    },

    pauseMusic() {
        const np = this.musicState.nowPlaying;
        if (!np || np.paused) return;
        this.musicState.nowPlaying = pauseTrack(np);
        this.clearMusicTimer();
        this.broadcastMusicState();
    },

    // Reanuda lo que estaba en pausa o, si no suena nada y hay cola (p. ej.
    // tras un reinicio del servidor), arranca la siguiente.
    resumeMusic() {
        const np = this.musicState.nowPlaying;
        if (np && np.paused) {
            this.musicState.nowPlaying = resumeTrack(np);
            this.scheduleMusicAdvance();
            this.broadcastMusicState();
            return;
        }
        const canAutoplay = this.musicSettings.autoplay && this.musicHistory.length;
        if (!np && !this.musicStarting && (this.musicState.queue.length || canAutoplay)) {
            this.playNextSong().catch(() => {});
        }
    },

    // Vacía la cola y corta lo que suena (botón "Vaciar" del panel y nueva
    // conexión con TikTok, ver resetContinuousStateForNewSession).
    clearMusic() {
        this.clearMusicTimer();
        this.musicGen += 1;
        this.musicStarting = false;
        this.musicState = { queue: [], nowPlaying: null };
        this.broadcastMusicState();
    },

    // Para dispose(): sin timers vivos.
    stopMusic() {
        this.clearMusicTimer();
        this.musicGen += 1;
    },

    // Cambio de fuente desde el panel. Al pasar a Spotify se corta la cola de
    // YouTube (si no, seguiría sonando en el panel encima de Spotify) y se
    // lee lo que suena en Spotify; al volver a YouTube se deja de leer
    // Spotify. Las pedidas por chat de la fuente anterior no se mudan: cada
    // una vive en su propia cola.
    switchMusicSource(previousSource) {
        console.log(`[${this.logId}] [MÚSICA] Fuente: ${previousSource || 'youtube'} -> ${this.musicSettings.source}.`);
        if (this.usesSpotify?.()) {
            this.clearMusicTimer();
            this.musicGen += 1;
            this.musicStarting = false;
            this.musicState = { queue: [], nowPlaying: null };
            this.maybeStartSpotifyPolling?.().catch?.(() => {});
        } else {
            this.stopSpotifyQueuePolling?.();
        }
        this.broadcastMusicState();
    },

    // Handlers de socket de esta área (los registra attachSocket en tenant.js).
    registerMusicHandlers(socket) {
        // Solo el panel controla la música; los overlays de OBS (clave de
        // solo lectura) únicamente avisan si el audio falló.
        const isPanel = () => socket.authMethod === 'jwt';

        // Cada botón actúa sobre la fuente elegida: la cola de YouTube que
        // maneja el servidor o la reproducción real de Spotify.
        const onSpotify = () => this.usesSpotify?.();
        socket.on('music_skip', () => {
            if (!isPanel()) return;
            if (onSpotify()) this.skipSpotifyTrack().catch(() => {});
            else this.playNextSong().catch(() => {});
        });
        socket.on('music_pause', () => {
            if (!isPanel()) return;
            if (onSpotify()) this.pauseSpotify().catch(() => {});
            else this.pauseMusic();
        });
        socket.on('music_resume', () => {
            if (!isPanel()) return;
            if (onSpotify()) this.resumeSpotify().catch(() => {});
            else this.resumeMusic();
        });
        socket.on('clear_music_queue', () => {
            if (!isPanel()) return;
            if (onSpotify()) this.clearSpotifyRequests();
            else this.clearMusic();
        });

        socket.on('remove_music_request', (id) => {
            if (!isPanel()) return;
            if (onSpotify()) {
                this.removeSpotifyRequest(id);
                return;
            }
            const before = this.musicState.queue.length;
            this.musicState.queue = this.musicState.queue.filter((r) => r.id !== Number(id));
            if (this.musicState.queue.length !== before) this.broadcastMusicState();
        });

        // Un reproductor no pudo cargar el audio de la canción `id`. Varios
        // reproductores pueden avisar a la vez: solo cuenta si `id` sigue
        // siendo la que suena (el primero la salta, los demás llegan tarde).
        socket.on('music_playback_error', (id, reason) => {
            const np = this.musicState.nowPlaying;
            if (!np || np.id !== Number(id)) return;
            if (reason === 'embed_blocked' && !np.streamToken && !np.altTried) {
                np.altTried = true;
                this.replaceBlockedTrack(np).catch(() => {});
                return;
            }
            console.error(`[${this.logId}] [MÚSICA] Un reproductor no pudo cargar "${np.title}": se salta.`);
            this.musicNotice(`"${np.title}" no se pudo reproducir: se pasa a la siguiente.`);
            this.playNextSong().catch(() => {});
        });

        // Reproductor de YouTube: terminó la canción `id`. Varios pueden
        // avisar: solo cuenta el primero, y no si apenas empezó (un
        // reproductor que falla al cargar no debe saltarse la canción).
        socket.on('music_track_ended', (id) => {
            const np = this.musicState.nowPlaying;
            if (!np || np.id !== Number(id) || np.paused || elapsedMs(np) < 5000) return;
            this.playNextSong().catch(() => {});
        });

        // Reproductor de YouTube: la canción `id` empezó a sonar de verdad en
        // el segundo `positionSec` (después del anuncio, si hubo). Se corre el
        // reloj para que el timer de seguridad y los reproductores que se
        // abran después vayan donde va la música.
        socket.on('music_track_playing', (id, positionSec) => {
            const np = this.musicState.nowPlaying;
            const position = Number(positionSec);
            if (!np || np.id !== Number(id) || np.paused || np.streamToken || !Number.isFinite(position) || position < 0) return;
            np.startedAt = Date.now() - Math.min(position, np.durationSec) * 1000;
            this.scheduleMusicAdvance();
        });

        socket.on('update_music_settings', (newSettings) => {
            if (!isPanel()) return;
            const previousVolume = this.musicSettings.volume;
            const previousSource = this.musicSettings.source;
            this.musicSettings = sanitizeMusicSettings(newSettings, this.musicSettings);
            this.broadcast.emit('music_settings_update', this.getMusicSettingsPublicState());
            if (this.musicSettings.source !== previousSource) {
                this.switchMusicSource(previousSource);
            } else if (this.musicSettings.volume !== previousVolume || newSettings?.maxQueueSize !== undefined) {
                // Con Spotify el volumen es el de su reproductor real.
                if (this.usesSpotify?.() && this.musicSettings.volume !== previousVolume) this.setSpotifyVolume(this.musicSettings.volume).catch(() => {});
                this.broadcastMusicState();
            }
            // Que sobreviva a un reinicio y a entrar desde otro dispositivo.
            // Se guarda en la misma columna que usaban los ajustes de Spotify.
            db.setMusicSettings(this.licenseId, this.musicSettings).catch((err) => {
                console.error(`[${this.logId}] No se pudieron guardar los ajustes de música:`, err.message);
            });
        });

        // ─────────────────────────────────────────────
        // EVENTOS PARA EL OVERLAY MULTI-APP
        // (Color Says ya no participa: se transmite directo desde su pantalla)
        // ─────────────────────────────────────────────
        socket.on('set_active_app', (appId) => {
            this.activeApp = appId;
            this.broadcast.emit('active_app_changed', this.activeApp);
        });

        // Botón "Refrescar overlays" del panel (pestaña Overlays): no toca
        // ningún estado, solo le pide a cada ventana de overlay que recargue
        // la página (p. ej. tras un deploy de frontend). El propio panel
        // también está en este room pero IGNORA este evento (ver el guard
        // `if (overlayMode)` en App.jsx).
        socket.on('refresh_overlays', () => {
            this.broadcast.emit('force_overlay_refresh');
        });
    },
};
