// Spotify como fuente OPCIONAL de la música de !play (la de siempre es
// YouTube, ver lib/tenant/music.js): si el streamer elige Spotify en la
// pestaña Música y conectó su cuenta (Premium), !play busca en Spotify y
// agrega la canción a SU cola real; el audio sale de su propia app de
// Spotify, no del panel.
// Métodos de Tenant (se agregan a su prototipo en tenant.js). Los permisos,
// el interruptor y el tamaño del overlay son los mismos de la música
// (this.musicSettings); el estado sale por los mismos eventos
// (music_queue_update / music_error), con la forma de getMusicPublicState,
// para que el panel y el overlay no tengan que saber de qué fuente viene.
const db = require('../../db');
const spotify = require('../../spotify');
const {
    SPOTIFY_QUEUE_DISPLAY_SIZE_DEFAULT,
    SPOTIFY_QUEUE_INTERNAL_CAP,
    SPOTIFY_POLL_INTERVAL_MS,
    createSpotifyRequest,
    publicSpotifyRequest,
    reconcileSpotifyRequests,
    nextSpotifyPollDelay,
} = require('../../lib/tenantHelpers');

module.exports = {
    // ==========================================
    // LÓGICA: SPOTIFY (!play/!skip/!revoke)
    // ==========================================
    initSpotifyState() {
        // `nowPlaying` cubre lo que suena AHORA (lo haya pedido alguien por
        // chat o no) — `queue` son las pedidas por chat que siguen
        // pendientes (ver spotifyQueueSync.js).
        this.spotifyQueueState = { queue: [], nowPlaying: null };
        this.spotifyQueueCounter = 0;
        this.spotifyPollInterval = null;
        this.spotifyPlayback = null;
        this.spotifyEmptyReads = 0;
    },

    usesSpotify() {
        return this.musicSettings?.source === 'spotify';
    },

    // Misma forma que getMusicPublicState (YouTube), sin `streamPath`: el
    // audio no pasa por la plataforma. `queue` son las próximas pedidas por
    // chat, SIN repetir la que ya se muestra en `nowPlaying`.
    getSpotifyQueuePublicState() {
        const upcoming = this.spotifyQueueState.queue.filter((song) => !song.playing);
        const np = this.spotifyQueueState.nowPlaying;
        const playback = this.spotifyPlayback;
        return {
            source: 'spotify',
            nowPlaying: np ? {
                ...np,
                id: np.uri,
                paused: playback ? !playback.isPlaying : false,
                elapsedMs: null,
                serverNow: Date.now(),
            } : null,
            // Sin los campos internos de seguimiento (cuándo se pidió, si Spotify ya la mostró...).
            queue: upcoming.slice(0, this.musicSettings?.maxQueueSize || SPOTIFY_QUEUE_DISPLAY_SIZE_DEFAULT).map(publicSpotifyRequest),
            totalQueued: upcoming.length,
            volume: this.musicSettings?.volume,
        };
    },

    // Solo cuando Spotify es la fuente elegida: si no, lo que manda en el
    // panel y el overlay es la cola de YouTube.
    broadcastSpotifyQueue() {
        if (!this.usesSpotify()) return;
        this.broadcast.emit('music_queue_update', this.getSpotifyQueuePublicState());
    },

    spotifyNotice(message) {
        this.broadcast.emit('music_error', { message });
    },

    // Comandos del chat con Spotify como fuente. El interruptor general y el
    // "es un comando" ya los revisó processPlayCommand (music.js). Logueado
    // paso a paso a propósito — el motivo más común de "!play no hace nada"
    // es un permiso que lo rechaza en silencio (por diseño, para no ensuciar
    // el chat).
    processSpotifyCommand(comment, data, identity) {
        const username = data.uniqueId;
        if (!username) return;

        if (/^!skip\s*$/i.test(comment)) {
            if (!this.isAuthorizedForMusicCommands(data, identity)) {
                console.log(`[${this.logId}] [SPOTIFY] !skip de @${username} RECHAZADO — no cumple los permisos configurados.`);
                return;
            }
            console.log(`[${this.logId}] [SPOTIFY] !skip de @${username} autorizado — saltando canción...`);
            this.skipSpotifyTrack().catch((err) => {
                console.error(`[${this.logId}] [SPOTIFY] Error inesperado en !skip de @${username}:`, err.message);
            });
            return;
        }

        if (/^!revoke\s*$/i.test(comment)) {
            console.log(`[${this.logId}] [SPOTIFY] !revoke de @${username} — sacando sus pedidos de la lista.`);
            this.revokeSpotifyRequest(username);
            return;
        }

        const match = /^!play\s+(.+)/i.exec(comment);
        const query = match ? match[1].trim().slice(0, 200) : '';
        if (!query) return;
        if (!this.isAuthorizedForMusicCommands(data, identity)) {
            console.log(`[${this.logId}] [SPOTIFY] !play "${query}" de @${username} RECHAZADO — no cumple los permisos configurados (isModerator: ${data.isModerator}, teamMemberLevel: ${data.teamMemberLevel}).`);
            return;
        }

        console.log(`[${this.logId}] [SPOTIFY] !play "${query}" de @${username} autorizado — buscando en Spotify...`);
        this.requestSpotifySong(username, query).catch((err) => {
            console.error(`[${this.logId}] [SPOTIFY] Error inesperado en !play de @${username}:`, err.message);
        });
    },

    // Única puerta a la cuenta de Spotify de esta licencia. Si la licencia no
    // puede usar Spotify (ver spotify.isLicenseAllowed — p. ej. un plan sin
    // derecho) o conecta con la app de la plataforma sin tener ya cupo en
    // ella, se comporta como "sin cuenta conectada", un caso que todos los
    // llamadores ya manejan: los comandos se ignoran y el polling se apaga.
    // Lee la licencia de la DB en cada llamada a propósito, en vez de fiarse
    // de `this.licenseType`, que queda fijo desde que se creó el Tenant y no
    // ve una compra o cambio de plan posterior. Se mira antes que la cuenta
    // para no descifrar tokens que no se van a usar.
    async getAllowedSpotifyAccount() {
        // Sin las columnas JSON: esto corre cada 4 segundos mientras haya una
        // cuenta conectada (ver LICENSE_CORE_COLUMNS en db.js).
        const license = await db.findCoreById(this.licenseId);
        if (!spotify.isLicenseAllowed(license)) return null;
        const account = await db.getSpotifyAccount(this.licenseId);
        if (!account) return null;
        // Una cuenta con app propia (`account.app`) no depende de ningún
        // cupo. Con la de la plataforma solo sirve mientras la licencia
        // conserve su lugar entre los primeros Lifetime (o sea admin).
        if (!account.app && !license.is_admin) {
            const slotHolders = await db.getSharedSpotifySlotHolders(spotify.SHARED_SLOTS_TOTAL);
            if (!slotHolders.includes(this.licenseId)) return null;
        }
        return account;
    },

    // Access token vigente de la cuenta, o null si la conexión ya no existe
    // (en ese caso ya se borró y se avisó al panel: el llamador solo tiene que
    // salir). Cualquier otro fallo se vuelve a lanzar, para que cada llamador
    // conserve su manejo de siempre.
    async getSpotifyAccessTokenOrDrop(account) {
        try {
            return await spotify.getValidAccessToken(account);
        } catch (err) {
            if (!(err instanceof spotify.SpotifyRefreshTokenExpiredError)) throw err;
            await this.dropExpiredSpotifyAccount();
            return null;
        }
    },

    // Spotify caduca la conexión a los 6 meses de la autorización (o antes, si
    // el streamer revoca el acceso desde su cuenta de Spotify): el refresh
    // responde invalid_grant y reintentar no sirve. Se borra la cuenta guardada
    // (la app propia, si tiene, se queda) para que el panel pase a "Sin
    // conectar" con el botón de volver a conectar — antes seguía diciendo
    // "Conectado" sin que nada funcionara —, se apaga el polling y se avisa UNA
    // vez.
    async dropExpiredSpotifyAccount() {
        console.warn(`[${this.logId}] [SPOTIFY] La conexión con Spotify venció o el streamer revocó el acceso — se borra la cuenta guardada, hay que volver a conectarla.`);
        await db.deleteSpotifyAccount(this.licenseId);
        this.stopSpotifyQueuePolling();
        if (this.spotifyQueueState.nowPlaying) {
            this.spotifyQueueState.nowPlaying = null;
            this.broadcastSpotifyQueue();
        }
        this.spotifyNotice('Tu conexión con Spotify venció (Spotify la renueva cada 6 meses): vuelve a conectarla desde el panel.');
    },

    // Salta a la siguiente canción en la reproducción REAL de Spotify
    // (POST /me/player/next) — a diferencia de !revoke, esto sí actúa sobre
    // la cola de verdad, no solo sobre nuestra lista de "lo pedido".
    async skipSpotifyTrack() {
        const account = await this.getAllowedSpotifyAccount();
        if (!account) {
            console.log(`[${this.logId}] [SPOTIFY] !skip ignorado — no hay una cuenta de Spotify utilizable (sin conectar, sin derecho por el plan o sin cupo).`);
            return;
        }
        let accessToken;
        try {
            accessToken = await this.getSpotifyAccessTokenOrDrop(account);
            if (!accessToken) return; // la conexión caducó: ya se borró y se avisó
        } catch (err) {
            console.error(`[${this.logId}] [SPOTIFY] No se pudo renovar el token para !skip:`, err.message);
            this.spotifyNotice('Tu conexión con Spotify venció — reconéctala desde el panel.');
            return;
        }
        try {
            await spotify.skipToNext(accessToken);
            console.log(`[${this.logId}] [SPOTIFY] !skip OK.`);
            // Cambió la canción: se lee enseguida para que el overlay muestre
            // la nueva (Spotify tarda un instante en reflejar el salto).
            this.requestSpotifyPollSoon(1500);
        } catch (err) {
            console.error(`[${this.logId}] [SPOTIFY] !skip falló — code: ${err.code || 'N/A'}, mensaje: ${err.message}`);
            this.spotifyNotice(this.describeSpotifyError(err, account));
        }
    },

    // OJO — limitación real de la API de Spotify, no una decisión nuestra:
    // no existe ningún endpoint público para sacar una canción puntual de
    // la cola de reproducción. Esto SOLO borra la entrada de nuestra propia
    // lista (la que alimenta el panel/overlay de "pedidas por chat") — la
    // canción puede seguir sonando en su turno igual. Filtra por
    // `requestedBy` a propósito: un usuario nunca puede tocar pedidos de
    // otro (pedido explícito), y de paso queda sin necesidad de permisos
    // extra — si nunca pudo pedir nada, esto no encuentra nada suyo que borrar.
    revokeSpotifyRequest(username) {
        const before = this.spotifyQueueState.queue.length;
        this.spotifyQueueState.queue = this.spotifyQueueState.queue.filter((song) => song.requestedBy !== username);
        if (this.spotifyQueueState.queue.length !== before) {
            this.broadcastSpotifyQueue();
        }
    },

    // Traduce los errores esperables de la API de Spotify (ver spotify.js)
    // a un mensaje que el streamer entienda — reusado por skip/volumen.
    // `account` (opcional) dice con qué app conectó: el arreglo de "cuenta
    // no habilitada" es distinto si es la suya o la de la plataforma.
    describeSpotifyError(err, account) {
        if (err instanceof spotify.SpotifyPlaybackError && err.code === 'NO_ACTIVE_DEVICE') {
            return 'Abre Spotify y dale play en algún dispositivo para poder controlarlo.';
        }
        if (err instanceof spotify.SpotifyPlaybackError && err.code === 'PREMIUM_REQUIRED') {
            return 'Se necesita Spotify Premium para esta acción.';
        }
        // Una cuenta que conectó bien pero ya no figura en la lista de
        // usuarios de la app de Spotify (ver spotify.js) — sin este caso
        // caía en el mensaje genérico, o peor, en "necesita Premium".
        if (err instanceof spotify.SpotifyUserNotRegisteredError) {
            if (account?.app) {
                return 'Tu cuenta de Spotify ya no figura en los usuarios de tu app — agrégala en User Management, dentro de tu app en el dashboard de Spotify.';
            }
            return 'Tu cuenta de Spotify ya no está habilitada para esta plataforma — contacta al administrador para que la vuelva a habilitar.';
        }
        return 'No se pudo completar la acción en Spotify.';
    },

    // Busca la canción en Spotify y la agrega a la cola DEL STREAMER (su
    // cuenta conectada, ver /api/spotify/connect). Los errores esperables
    // (sin cuenta conectada, sin dispositivo activo, sin Premium) se
    // reportan al panel vía `music_error` — nunca al chat, el streamer es
    // quien decide si lo comenta en vivo o no.
    async requestSpotifySong(username, query) {
        const account = await this.getAllowedSpotifyAccount();
        if (!account) {
            console.log(`[${this.logId}] [SPOTIFY] !play ignorado — no hay una cuenta de Spotify utilizable (sin conectar o sin app con qué conectar).`);
            // Eligió Spotify como fuente pero no hay cuenta: se le avisa al
            // panel (nunca al chat) para que conecte o vuelva a YouTube.
            this.spotifyNotice(`@${username} pidió una canción, pero no hay una cuenta de Spotify conectada: conéctala o elige YouTube como fuente.`);
            return;
        }

        let accessToken;
        try {
            accessToken = await this.getSpotifyAccessTokenOrDrop(account);
            if (!accessToken) return; // la conexión caducó: ya se borró y se avisó
            console.log(`[${this.logId}] [SPOTIFY] Token OK (renovado si hacía falta).`);
        } catch (err) {
            console.error(`[${this.logId}] [SPOTIFY] No se pudo renovar el token para !play:`, err.message);
            this.spotifyNotice('Tu conexión con Spotify venció — reconéctala desde el panel.');
            return;
        }

        // Antes un fallo de la búsqueda (p. ej. la cuenta ya no figura en la
        // lista de usuarios de la app) escapaba al .catch de processPlayCommand
        // y solo dejaba un log: el streamer veía que !play "no hace nada".
        let track;
        try {
            track = await spotify.searchTrack(accessToken, query);
        } catch (err) {
            console.error(`[${this.logId}] [SPOTIFY] Búsqueda de "${query}" falló — code: ${err.code || 'N/A'}, mensaje: ${err.message}`);
            this.spotifyNotice(this.describeSpotifyError(err, account));
            return;
        }
        if (!track) {
            console.log(`[${this.logId}] [SPOTIFY] Búsqueda de "${query}" no encontró ninguna canción.`);
            this.spotifyNotice(`@${username} pidió "${query}" — no se encontró ninguna canción.`);
            return;
        }
        console.log(`[${this.logId}] [SPOTIFY] Encontrado: "${track.name}" (${(track.artists || []).map((a) => a.name).join(', ')}) — agregando a la cola...`);

        try {
            await spotify.addToQueue(accessToken, track.uri);
            console.log(`[${this.logId}] [SPOTIFY] !play OK — agregada a la cola real de Spotify.`);
        } catch (err) {
            console.error(`[${this.logId}] [SPOTIFY] addToQueue falló — code: ${err.code || 'N/A'}, mensaje: ${err.message}`);
            this.spotifyNotice(this.describeSpotifyError(err, account));
            return;
        }

        // Spotify ya la aceptó: se queda en la lista hasta que haya pruebas de que se tocó (ver spotifyQueueSync.js).
        this.spotifyQueueState.queue.push(createSpotifyRequest({ id: ++this.spotifyQueueCounter, track, username }));
        if (this.spotifyQueueState.queue.length > SPOTIFY_QUEUE_INTERNAL_CAP) this.spotifyQueueState.queue.shift();
        this.broadcastSpotifyQueue();
        // Se lee pronto para confirmarla en la cola real (ver nextSpotifyPollDelay).
        this.requestSpotifyPollSoon(SPOTIFY_POLL_INTERVAL_MS);
    },

    // Lecturas de la cola REAL de Spotify bajo demanda, no cada 4 s fijos:
    // cada lectura programa la siguiente según lo que vio (ver
    // nextSpotifyPollDelay en lib/spotifyQueueSync.js: pedidos recién
    // aceptados, fin de la canción actual y un respaldo de 30 s), y solo
    // mientras el streamer está en vivo (`liveConnected`). Antes era un
    // setInterval de 4 s que corría todo el día con un panel u overlay
    // abierto, y cada vuelta consultaba también la base: casi todo el
    // egress de Supabase. `spotifyPollInterval` guarda el timer pendiente
    // (un setTimeout); `spotifyPollGen` invalida una lectura en curso cuando
    // se reprograma o se detiene mientras tanto.
    scheduleSpotifyPoll(delayMs) {
        if (this.spotifyPollInterval) clearTimeout(this.spotifyPollInterval);
        this.spotifyPollGen = (this.spotifyPollGen || 0) + 1;
        this.spotifyPollInterval = setTimeout(() => this.runScheduledSpotifyPoll(), delayMs);
        if (this.spotifyPollInterval.unref) this.spotifyPollInterval.unref();
    },

    async runScheduledSpotifyPoll() {
        this.spotifyPollInterval = null;
        const gen = this.spotifyPollGen;
        let outcome;
        try {
            outcome = await this.pollSpotifyQueue();
        } catch (err) {
            console.error(`[${this.logId}] [SPOTIFY] Lectura de la cola falló:`, err.message);
        }
        // Se reprogramó (p. ej. un !play mientras tanto) o se detuvo: esa
        // otra llamada ya decidió la próxima lectura.
        if (gen !== this.spotifyPollGen || this.spotifyPollInterval) return;
        if (outcome === 'stopped') return;
        // Fuera de vivo no se sigue leyendo: el overlay conserva lo último y
        // se retoma al volver a conectarse al LIVE (ver connection.js). Si el
        // streamer volvió a YouTube como fuente, tampoco.
        if (!this.liveConnected || !this.usesSpotify()) return;
        this.scheduleSpotifyPoll(nextSpotifyPollDelay({ requests: this.spotifyQueueState.queue, playback: this.spotifyPlayback }));
    },

    // Arranca las lecturas si no hay una programada (no pisa una ya en
    // camino). Lo llaman !play y la conexión al LIVE.
    startSpotifyQueuePolling() {
        if (this.spotifyPollInterval) return;
        this.scheduleSpotifyPoll(SPOTIFY_POLL_INTERVAL_MS);
    },

    // Lee pronto aunque ya hubiera una lectura programada más tarde: tras un
    // !skip o un !play algo cambió y el overlay tiene que mostrarlo ya.
    requestSpotifyPollSoon(delayMs = SPOTIFY_POLL_INTERVAL_MS) {
        this.scheduleSpotifyPoll(delayMs);
    },

    stopSpotifyQueuePolling() {
        this.spotifyPollGen = (this.spotifyPollGen || 0) + 1;
        if (this.spotifyPollInterval) {
            clearTimeout(this.spotifyPollInterval);
            this.spotifyPollInterval = null;
        }
    },

    // Pedido explícito ("el overlay de Playlist nunca debe estar vacío"):
    // cuando se conecta un panel u overlay, o el streamer entra en vivo, se
    // lee lo que suena para mostrarlo aunque nadie haya pedido nada. En vivo
    // eso arranca las lecturas programadas; fuera de vivo es UNA lectura
    // suelta (el overlay muestra lo que suena al abrirlo y nada más). Si ya
    // hay una lectura programada no hace nada, ni siquiera consulta la base.
    async maybeStartSpotifyPolling() {
        if (!this.usesSpotify() || this.spotifyPollInterval) return;
        const account = await this.getAllowedSpotifyAccount();
        if (!account) return;
        if (this.liveConnected) {
            this.scheduleSpotifyPoll(0);
            return;
        }
        this.pollSpotifyQueue().catch(() => {});
    },

    // Corre en cada tick: 1) arma `nowPlaying` a partir de lo que Spotify
    // dice que suena AHORA de verdad (lo haya pedido alguien por chat o
    // no — pedido explícito), cruzando el URI contra nuestra propia lista
    // para heredar `requestedBy` si corresponde; y 2) el mecanismo de
    // siempre para saber que un pedido por chat "ya terminó/lo saltearon":
    // compara nuestra lista contra currently_playing/queue de Spotify — lo
    // que ya no está en ninguna de las dos partes se da por reproducido y
    // se saca; lo que coincide con currently_playing se marca `playing`. A
    // propósito NO copia la cola entera de Spotify (que puede traer
    // canciones ajenas al chat que el streamer agregó a mano) — la lista
    // de "próximas" sigue siendo solo lo que llegó por !play.
    async pollSpotifyQueue() {
        const account = await this.getAllowedSpotifyAccount();
        if (!account) {
            this.stopSpotifyQueuePolling();
            if (this.spotifyQueueState.nowPlaying) {
                this.spotifyQueueState.nowPlaying = null;
                this.broadcastSpotifyQueue();
            }
            return 'stopped';
        }

        let accessToken;
        try {
            accessToken = await this.getSpotifyAccessTokenOrDrop(account);
            if (!accessToken) return 'stopped'; // la conexión caducó: ya se borró, se avisó y el polling se apagó
        } catch (err) {
            console.error(`[${this.logId}] [SPOTIFY] Polling: no se pudo renovar el token, reintenta en el próximo tick:`, err.message);
            return;
        }

        let live;
        try {
            live = await spotify.getQueue(accessToken);
        } catch (err) {
            console.error(`[${this.logId}] [SPOTIFY] Polling: no se pudo leer la cola real, reintenta en el próximo tick:`, err.message);
            return;
        }

        // Duración y avance de lo que suena, para leer de nuevo justo cuando
        // termine (ver nextSpotifyPollDelay). Si falla, la próxima lectura
        // usa el respaldo de 30 s: no vale perder la lectura de la cola.
        try {
            const playback = await spotify.getPlaybackState(accessToken);
            this.spotifyPlayback = playback ? { ...playback, readAt: Date.now() } : null;
        } catch (err) {
            this.spotifyPlayback = null;
            console.error(`[${this.logId}] [SPOTIFY] No se pudo leer el avance de la canción:`, err.message);
        }

        const currentUri = live.currently_playing?.uri || null;

        const before = JSON.stringify([this.spotifyQueueState.nowPlaying?.uri, this.spotifyPlaying, this.spotifyQueueState.queue.map((s) => [s.uri, s.playing])]);

        // Qué pedidos siguen pendientes. Una canción que Spotify aceptó pero todavía no muestra en su cola NO se saca
        // (la lectura tarda en reflejarla): antes se borraba a los pocos segundos y los espectadores la volvían a pedir.
        const result = reconcileSpotifyRequests(this.spotifyQueueState.queue, live, { emptyReads: this.spotifyEmptyReads || 0 });
        this.spotifyQueueState.queue = result.requests;
        this.spotifyEmptyReads = result.emptyReads;
        for (const { request, reason } of result.dropped) {
            console.log(`[${this.logId}] [SPOTIFY] "${request.title}" (pedida por @${request.requestedBy}) sale de la lista: ${reason}.`);
        }

        if (currentUri) {
            const track = live.currently_playing;
            this.spotifyQueueState.nowPlaying = {
                uri: currentUri,
                title: track.name,
                artist: (track.artists || []).map((a) => a.name).join(', '),
                albumArt: track.album?.images?.[track.album.images.length - 1]?.url || '',
                requestedBy: result.currentRequest?.requestedBy || null,
            };
        } else {
            this.spotifyQueueState.nowPlaying = null;
        }

        // También cuenta pausar/reanudar: el panel muestra el botón que toca.
        this.spotifyPlaying = this.spotifyPlayback ? this.spotifyPlayback.isPlaying : null;
        const after = JSON.stringify([this.spotifyQueueState.nowPlaying?.uri, this.spotifyPlaying, this.spotifyQueueState.queue.map((s) => [s.uri, s.playing])]);
        if (before !== after) {
            this.broadcastSpotifyQueue();
        }
        // A propósito NO se apaga con la cola de pedidos vacía: en vivo se
        // sigue leyendo para mostrar "now playing" (ver
        // runScheduledSpotifyPoll, que programa la próxima lectura).
    },

    // ── Acciones del panel con Spotify como fuente (las llama music.js) ──
    // Todas actúan sobre la reproducción REAL de Spotify (Premium +
    // dispositivo activo), salvo vaciar, que solo limpia nuestra lista.
    async withSpotifyToken(label, action) {
        const account = await this.getAllowedSpotifyAccount();
        if (!account) {
            this.spotifyNotice('Conecta tu cuenta de Spotify en la pestaña Música para controlarla desde aquí.');
            return;
        }
        try {
            const accessToken = await this.getSpotifyAccessTokenOrDrop(account);
            if (!accessToken) return; // la conexión caducó: ya se borró y se avisó
            await action(accessToken);
            this.requestSpotifyPollSoon(1500);
        } catch (err) {
            console.error(`[${this.logId}] [SPOTIFY] ${label} falló — code: ${err.code || 'N/A'}, mensaje: ${err.message}`);
            this.spotifyNotice(this.describeSpotifyError(err, account));
        }
    },

    pauseSpotify() {
        return this.withSpotifyToken('Pausar', (token) => spotify.pausePlayback(token));
    },

    resumeSpotify() {
        return this.withSpotifyToken('Reanudar', (token) => spotify.resumePlayback(token));
    },

    setSpotifyVolume(volumePercent) {
        const volume = Math.max(0, Math.min(100, Math.round(Number(volumePercent) || 0)));
        return this.withSpotifyToken('Volumen', (token) => spotify.setVolume(token, volume));
    },

    // La API no deja sacar canciones de la cola real: esto solo vacía la
    // lista de pedidas por chat (el polling sigue, para "now playing").
    clearSpotifyRequests() {
        this.spotifyQueueState.queue = [];
        this.broadcastSpotifyQueue();
    },

    removeSpotifyRequest(id) {
        const before = this.spotifyQueueState.queue.length;
        this.spotifyQueueState.queue = this.spotifyQueueState.queue.filter((song) => String(song.id) !== String(id));
        if (this.spotifyQueueState.queue.length !== before) this.broadcastSpotifyQueue();
    },
};
