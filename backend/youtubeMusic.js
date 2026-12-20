// Música de !play con YouTube, vía youtubei.js (cliente de la API interna de
// YouTube, "InnerTube"). Reemplaza a la integración con Spotify, que exigía
// Premium y un dispositivo activo para poder agregar canciones a la cola.
//
// Cómo funciona:
//   - searchSong: busca en YouTube Music (canciones) y, si no hay nada, en
//     YouTube normal. Devuelve solo lo que necesita la cola.
//   - openAudioStream: resuelve la URL del audio (googlevideo) y la pide
//     DESDE EL SERVIDOR. Esas URLs solo funcionan desde la IP que las pidió,
//     así que el navegador no puede usarlas directo: /api/music/stream hace
//     de intermediario (con soporte de Range para poder adelantar).
//
// Límites conocidos (decisión de producto, ver la conversación con el dueño):
//   - Va contra los términos de uso de YouTube. Lo esperable es que YouTube
//     bloquee la IP del servidor o pida "confirmar que no eres un bot", no
//     consecuencias legales. Si pasa, la salida es la misma que en el
//     Downloader: un proxy residencial (ver MUSIC_YOUTUBE_PROXY abajo).
//   - YouTube cambia su reproductor seguido: si deja de funcionar, lo primero
//     es actualizar youtubei.js.
//
// youtubei.js es solo ESM y el backend es CommonJS: se carga con import()
// dinámico (funciona en cualquier Node >= 18, sin depender de require(esm)).
const vm = require('vm');
const crypto = require('crypto');

// Canciones de más de 10 minutos casi siempre son mixes o "1 hora de...":
// una sola ocuparía todo el directo. Directos en vivo (duración 0) tampoco.
const MAX_SONG_SECONDS = 10 * 60;

// Las URLs de googlevideo vencen a las ~6 h; se guardan 1 h para no
// resolverlas de nuevo en cada petición de Range del mismo <audio>.
const AUDIO_URL_TTL_MS = 60 * 60 * 1000;
const AUDIO_URL_CACHE_MAX = 200;

// La sesión de InnerTube (visitor data, reproductor descargado) se renueva
// cada pocas horas: YouTube cambia el reproductor y una sesión vieja empieza
// a dar URLs que ya no descifran.
const SESSION_TTL_MS = 3 * 60 * 60 * 1000;

// Clientes de InnerTube que se prueban en orden para conseguir el audio.
// Algunos exigen un "PO token" (anti-bot) y devuelven URLs que dan 403; por
// eso se comprueba cada URL con una petición mínima antes de darla por buena.
const STREAM_CLIENTS = ['TV', 'WEB_EMBEDDED', 'IOS', 'ANDROID_VR', 'WEB'];

class MusicSearchError extends Error {}
class MusicStreamError extends Error {}

// Proxy opcional para todo lo que habla con YouTube (búsqueda y audio). Mismo
// criterio que YTDL_YOUTUBE_PROXY del Downloader: una o varias URLs separadas
// por comas. Sin la variable va directo.
//
// Se usa UN proxy a la vez (`currentProxy`), no uno al azar por petición: las
// URLs de audio de googlevideo solo sirven desde la IP que las pidió, así que
// resolver con una IP y descargar con otra daría 403.
function configuredProxies() {
    return String(process.env.MUSIC_YOUTUBE_PROXY || '').split(',').map(normalizeProxy).filter(Boolean);
}

// Los proveedores de proxies suelen entregarlos como "host:puerto:usuario:clave"
// (o "host:puerto"), no como URL. Se aceptan las tres formas y se devuelve
// siempre una URL http:// con usuario y clave escapados.
function normalizeProxy(raw) {
    const value = String(raw || '').trim();
    if (!value) return null;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
    const parts = value.split(':');
    if (parts.length === 2) return `http://${parts[0]}:${parts[1]}`;
    if (parts.length >= 4) {
        const [host, port, user, ...rest] = parts;
        const pass = rest.join(':');
        return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
    }
    return null;
}

const SESSION_RE = /(session-)([A-Za-z0-9]+)/i;
const SESSION_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

function randomSessionId(length) {
    const bytes = crypto.randomBytes(length);
    let out = '';
    for (const b of bytes) out += SESSION_ALPHABET[b % SESSION_ALPHABET.length];
    return out;
}

// Proxies rotativos con sesión fija (scrapegw y casi todos los residenciales):
// la IP queda atada al "session-XXXX" del usuario, y cambiar XXXX da una IP
// nueva. Devuelve la misma URL con otra sesión, o null si no tiene sesión.
function withNewSession(proxyUrl) {
    let url;
    try { url = new URL(proxyUrl); } catch { return null; }
    const user = decodeURIComponent(url.username);
    const match = user.match(SESSION_RE);
    if (!match) return null;
    url.username = encodeURIComponent(user.replace(SESSION_RE, `$1${randomSessionId(match[2].length)}`));
    return url.toString();
}

let currentProxy;      // undefined = todavía no se eligió; null = sin proxy
let currentDispatcher = null;

function getProxy() {
    if (currentProxy === undefined) {
        const list = configuredProxies();
        currentProxy = list.length ? list[Math.floor(Math.random() * list.length)] : null;
    }
    return currentProxy;
}

// Cambia a otra IP: otra sesión del mismo proxy si se puede, si no otro proxy
// de la lista. `failedProxy` evita que dos pedidos que fallaron a la vez roten
// dos veces seguidas. Devuelve false si no hay a dónde rotar.
function rotateProxy(failedProxy) {
    if (getProxy() !== failedProxy) return true; // otro pedido ya rotó
    const list = configuredProxies();
    const others = list.filter((p) => p !== failedProxy);
    const base = others.length ? others[Math.floor(Math.random() * others.length)] : failedProxy;
    const next = withNewSession(base) || (base !== failedProxy ? base : null);
    if (!next) return false;
    if (currentDispatcher) {
        const old = currentDispatcher;
        currentDispatcher = null;
        old.close().catch(() => {});
    }
    currentProxy = next;
    resetClient();
    audioUrlCache.clear(); // eran de la IP anterior
    return true;
}

// fetch que pasa por el proxy actual si hay uno configurado. Se usan el fetch
// y el ProxyAgent del MISMO paquete undici: mezclar el agente del paquete con
// el fetch global de Node puede fallar si sus versiones no coinciden.
function getFetch() {
    const proxy = getProxy();
    if (!proxy) return fetch;
    const { fetch: undiciFetch, ProxyAgent } = require('undici');
    if (!currentDispatcher) currentDispatcher = new ProxyAgent(proxy);
    const dispatcher = currentDispatcher;
    return async (input, init = {}) => {
        // youtubei.js llama a fetch con un Request del fetch global de Node, y
        // el fetch del paquete undici no lo reconoce (lo convierte a texto:
        // "Failed to parse URL from [object Request]"). Se desarma en URL +
        // opciones antes de pasarlo.
        if (input && typeof input === 'object' && !(input instanceof URL) && typeof input.url === 'string') {
            const req = input;
            const method = req.method || 'GET';
            const body = method === 'GET' || method === 'HEAD' ? undefined : Buffer.from(await req.arrayBuffer());
            init = {
                method,
                headers: Array.from(req.headers.entries()),
                body,
                redirect: req.redirect,
                signal: req.signal,
                ...init,
            };
            input = req.url;
        }
        return undiciFetch(input, { ...init, dispatcher });
    };
}

// youtubei.js necesita ejecutar un trozo del reproductor de YouTube para
// descifrar la firma y el parámetro `n` de las URLs de audio (sin esto,
// googlevideo responde 403 o limita la velocidad). La librería no trae un
// intérprete propio: hay que darle uno. Se usa un contexto de `vm` aparte,
// sin require ni process, y con tiempo máximo, para que ese código no vea
// nada del servidor. `vm` no es un aislamiento de seguridad completo, pero el
// código viene de youtube.com por HTTPS: el riesgo es el mismo que asume
// yt-dlp al ejecutar el mismo reproductor.
function evaluatePlayerScript(data, env) {
    const code = `${data.output}\nprocess(${JSON.stringify(env.n ?? '')}, ${JSON.stringify(env.sp ?? '')}, ${JSON.stringify(env.sig ?? '')});`;
    const sandbox = vm.createContext({ URL, URLSearchParams });
    return vm.runInContext(code, sandbox, { timeout: 5000 });
}

// Cookies de una cuenta de Google con sesión iniciada (MUSIC_YOUTUBE_COOKIE).
// Con sesión, YouTube casi nunca pide "confirmar que no eres un bot". Acepta
// la cabecera Cookie tal cual ("SID=...; HSID=...") o el contenido de un
// cookies.txt (formato Netscape, el que exportan las extensiones), del que se
// toman solo las de youtube.com/google.com. Usa una cuenta secundaria: YouTube
// puede suspender la cuenta que se use así.
function parseCookies(raw) {
    const value = String(raw || '').trim();
    if (!value) return '';
    // En Render las líneas a veces llegan unidas con "\n" literal.
    const text = value.replace(/\\n/g, '\n');
    if (!text.includes('\t')) return text.replace(/^cookie:\s*/i, '');
    const pairs = [];
    for (const line of text.split(/\r?\n/)) {
        const cleaned = line.replace(/^#HttpOnly_/, '');
        if (!cleaned.trim() || cleaned.startsWith('#')) continue;
        const cols = cleaned.split('\t');
        if (cols.length < 7) continue;
        const domain = cols[0].replace(/^\./, '').toLowerCase();
        if (!/(^|\.)(youtube|google)\.com$/.test(domain)) continue;
        pairs.push(`${cols[5]}=${cols[6]}`);
    }
    return pairs.join('; ');
}

let clientPromise = null;
let clientCreatedAt = 0;

async function createClient() {
    const { Innertube, Platform, UniversalCache, Log } = await import('youtubei.js');
    Platform.shim.eval = evaluatePlayerScript;
    // El parser imprime trazas enormes cada vez que YouTube estrena un nodo
    // que la librería no conoce; no afectan al resultado y ensucian los logs.
    if (Log && Log.setLevel && Log.Level) Log.setLevel(Log.Level.ERROR);
    const customFetch = getFetch();
    const cookie = parseCookies(process.env.MUSIC_YOUTUBE_COOKIE);
    return Innertube.create({
        retrieve_player: true,
        generate_session_locally: true,
        cache: new UniversalCache(false),
        fetch: customFetch,
        ...(cookie ? { cookie } : {}),
    });
}

// Una sola sesión compartida por todas las licencias. Si falla al crearse, se
// olvida para que el siguiente pedido lo intente de nuevo.
function getClient() {
    if (clientPromise && Date.now() - clientCreatedAt < SESSION_TTL_MS) return clientPromise;
    clientCreatedAt = Date.now();
    clientPromise = createClient().catch((err) => {
        clientPromise = null;
        throw err;
    });
    return clientPromise;
}

function resetClient() {
    clientPromise = null;
}

const textOf = (value) => (value == null ? '' : typeof value === 'string' ? value : String(value.text ?? value.toString?.() ?? ''));

// Miniatura más chica que sirva para una fila de 36px (la más pequeña de la lista).
function smallestThumbnail(thumbnails) {
    const list = Array.isArray(thumbnails) ? thumbnails.filter((t) => t && t.url) : [];
    if (!list.length) return '';
    return [...list].sort((a, b) => (a.width || 0) - (b.width || 0))[0].url;
}

function isPlayableDuration(seconds) {
    return Number.isFinite(seconds) && seconds > 0 && seconds <= MAX_SONG_SECONDS;
}

// Resultado de YouTube Music (MusicResponsiveListItem) a nuestra forma.
function fromMusicItem(item) {
    const videoId = item?.id;
    const durationSec = Number(item?.duration?.seconds) || 0;
    if (!videoId || !isPlayableDuration(durationSec)) return null;
    return {
        videoId,
        title: textOf(item.title) || 'Sin título',
        artist: (item.artists || []).map((a) => a.name).filter(Boolean).join(', ') || textOf(item.author?.name),
        durationSec,
        albumArt: smallestThumbnail(item.thumbnails || item.thumbnail?.contents),
    };
}

// Resultado de YouTube normal (Video) a nuestra forma.
function fromVideo(video) {
    const videoId = video?.video_id || video?.id;
    const durationSec = Number(video?.duration?.seconds) || 0;
    if (!videoId || video?.is_live || !isPlayableDuration(durationSec)) return null;
    return {
        videoId,
        title: textOf(video.title) || 'Sin título',
        artist: textOf(video.author?.name),
        durationSec,
        albumArt: smallestThumbnail(video.thumbnails),
    };
}

// Primera canción que sirva para `query`, o null si no hay ninguna. !play no
// deja elegir entre varias, así que se apuesta por la más relevante.
async function searchSong(query) {
    let yt;
    try {
        yt = await getClient();
    } catch (err) {
        throw new MusicSearchError(`No se pudo iniciar la sesión con YouTube: ${err.message}`);
    }
    try {
        const music = await yt.music.search(query, { type: 'song' });
        for (const item of music?.songs?.contents || []) {
            const song = fromMusicItem(item);
            if (song) return song;
        }
    } catch (err) {
        // YouTube Music a veces falla donde YouTube normal no: se sigue abajo.
        console.warn('[Música] Búsqueda en YouTube Music falló, se intenta en YouTube:', err.message);
    }
    try {
        const results = await yt.search(query, { type: 'video' });
        for (const video of results?.videos || []) {
            const song = fromVideo(video);
            if (song) return song;
        }
        return null;
    } catch (err) {
        resetClient();
        throw new MusicSearchError(`Búsqueda en YouTube falló: ${err.message}`);
    }
}

// videoId -> { url, mimeType, contentLength, at }
const audioUrlCache = new Map();

function rememberAudioUrl(videoId, entry) {
    audioUrlCache.set(videoId, { ...entry, at: Date.now() });
    while (audioUrlCache.size > AUDIO_URL_CACHE_MAX) audioUrlCache.delete(audioUrlCache.keys().next().value);
}

function cachedAudioUrl(videoId) {
    const entry = audioUrlCache.get(videoId);
    if (!entry) return null;
    if (Date.now() - entry.at > AUDIO_URL_TTL_MS) {
        audioUrlCache.delete(videoId);
        return null;
    }
    return entry;
}

// Formato de audio: Opus en WebM primero (cualquier Chromium lo reproduce,
// incluida la fuente de navegador de OBS) y, si no hay, AAC en MP4.
function chooseAudioFormat(info) {
    for (const format of ['webm', 'mp4']) {
        try {
            return info.chooseFormat({ type: 'audio', quality: 'best', format });
        } catch { /* ese formato no está: se prueba el siguiente */ }
    }
    return null;
}

// ¿La URL sirve de verdad? Un solo byte alcanza para saber si googlevideo la
// acepta o responde 403 (cliente que exige PO token).
async function probeAudioUrl(url) {
    const doFetch = getFetch();
    const res = await doFetch(url, { headers: { Range: 'bytes=0-0' } });
    try { await res.body?.cancel(); } catch { /* nada que cerrar */ }
    return res.ok;
}

// "Sign in to confirm you're not a bot": YouTube desconfía de la IP.
const isBotCheck = (failures) => failures.some((f) => /LOGIN_REQUIRED|not a bot/i.test(f));

// Cuántas IPs nuevas se prueban por canción antes de rendirse.
function maxRotations() {
    const n = Number(process.env.MUSIC_YOUTUBE_PROXY_ROTATIONS);
    return Number.isInteger(n) && n >= 0 ? Math.min(n, 10) : 4;
}

async function tryResolveAudioUrl(videoId) {
    const yt = await getClient();
    const failures = [];
    for (const client of STREAM_CLIENTS) {
        try {
            const info = await yt.getBasicInfo(videoId, { client });
            const status = info?.playability_status?.status;
            if (status && status !== 'OK') {
                failures.push(`${client}: ${status} ${info.playability_status.reason || ''}`.trim());
                continue;
            }
            const format = chooseAudioFormat(info);
            if (!format) {
                failures.push(`${client}: sin formato de audio`);
                continue;
            }
            const url = await format.decipher(yt.session.player);
            if (!url || !(await probeAudioUrl(url))) {
                failures.push(`${client}: googlevideo rechazó la URL`);
                continue;
            }
            return {
                entry: {
                    url,
                    mimeType: String(format.mime_type || 'audio/webm').split(';')[0],
                    contentLength: Number(format.content_length) || null,
                },
                failures,
            };
        } catch (err) {
            failures.push(`${client}: ${err.message}`);
        }
    }
    return { entry: null, failures };
}

async function resolveAudioUrl(videoId) {
    const cached = cachedAudioUrl(videoId);
    if (cached) return cached;
    const rotations = maxRotations();
    let failures = [];
    for (let attempt = 0; attempt <= rotations; attempt++) {
        const proxy = getProxy();
        let result;
        try {
            result = await tryResolveAudioUrl(videoId);
        } catch (err) {
            result = { entry: null, failures: [`sesión: ${err.message}`] };
        }
        if (result.entry) {
            rememberAudioUrl(videoId, result.entry);
            return result.entry;
        }
        failures = result.failures;
        // Solo vale la pena cambiar de IP si el problema fue la IP.
        if (!proxy || !isBotCheck(failures) || attempt === rotations) break;
        if (!rotateProxy(proxy)) break;
        console.warn(`[Música] YouTube pidió verificación a la IP del proxy; probando con otra (${attempt + 1}/${rotations}).`);
    }
    // Ningún cliente sirvió: la sesión puede haber quedado vieja.
    resetClient();
    throw new MusicStreamError(`No se pudo obtener el audio de ${videoId} (${failures.join(' | ')})`);
}

// Pide el audio a googlevideo reenviando el Range del navegador. Devuelve la
// Response de fetch tal cual (el llamador copia status y cabeceras). Si la
// URL guardada venció (403), se resuelve una nueva una sola vez.
async function openAudioStream(videoId, range) {
    let entry = await resolveAudioUrl(videoId);
    const doFetch = getFetch();
    const headers = range ? { Range: range } : {};
    let res = await doFetch(entry.url, { headers });
    if (res.status === 403) {
        try { await res.body?.cancel(); } catch { /* nada que cerrar */ }
        audioUrlCache.delete(videoId);
        entry = await resolveAudioUrl(videoId);
        res = await doFetch(entry.url, { headers });
    }
    if (!res.ok) {
        try { await res.body?.cancel(); } catch { /* nada que cerrar */ }
        throw new MusicStreamError(`googlevideo respondió ${res.status}`);
    }
    return { response: res, mimeType: entry.mimeType };
}

module.exports = {
    MAX_SONG_SECONDS,
    searchSong,
    resolveAudioUrl,
    openAudioStream,
    MusicSearchError,
    MusicStreamError,
    // Para las pruebas.
    _internal: { fromMusicItem, fromVideo, smallestThumbnail, isPlayableDuration, evaluatePlayerScript, normalizeProxy, withNewSession, parseCookies },
};
