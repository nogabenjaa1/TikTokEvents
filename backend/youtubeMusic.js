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
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { Readable } = require('stream');

// Canciones de más de 10 minutos casi siempre son mixes o "1 hora de...":
// una sola ocuparía todo el directo. Directos en vivo (duración 0) tampoco.
const MAX_SONG_SECONDS = 10 * 60;

// Las URLs de googlevideo vencen a las ~6 h; se guardan 1 h para no
// resolverlas de nuevo en cada petición de Range del mismo <audio>.
const AUDIO_URL_TTL_MS = 60 * 60 * 1000;
const AUDIO_URL_CACHE_MAX = 200;
// Canciones que se guardan bajadas en disco (a ~64 kbps son 1.5-2 MB cada
// una): alcanza para la que suena, las siguientes de la cola y repetidas.
const AUDIO_FILES_MAX = Math.max(5, Math.min(200, Number(process.env.MUSIC_AUDIO_FILES_MAX) || 40));
const AUDIO_DIR = path.join(os.tmpdir(), 'tkc-music-audio');

// La sesión de InnerTube (visitor data, reproductor descargado) se renueva
// cada pocas horas: YouTube cambia el reproductor y una sesión vieja empieza
// a dar URLs que ya no descifran.
const SESSION_TTL_MS = 3 * 60 * 60 * 1000;

// Clientes de InnerTube que se prueban en orden para conseguir el audio.
// Algunos exigen un "PO token" (anti-bot) y devuelven URLs que dan 403; por
// eso se comprueba cada URL con una petición mínima antes de darla por buena.
// Orden: primero los que no piden PO token (TV, TV_SIMPLY, ANDROID_VR); IOS y
// WEB al final, porque sin PO token googlevideo les deja bajar solo el
// principio del archivo y después responde 403.
const STREAM_CLIENTS = ['TV', 'TV_SIMPLY', 'ANDROID_VR', 'WEB_EMBEDDED', 'IOS', 'WEB'];

class MusicSearchError extends Error {}
class MusicStreamError extends Error {}

// Proxy opcional para todo lo que habla con YouTube (búsqueda y audio). Mismo
// criterio que YTDL_YOUTUBE_PROXY del Downloader: una o varias URLs separadas
// por comas. Sin la variable va directo.
//
// Se usa UN proxy a la vez (`currentProxy`), no uno al azar por petición: las
// URLs de audio de googlevideo solo sirven desde la IP que las pidió, así que
// resolver con una IP y descargar con otra daría 403.
// Sin MUSIC_YOUTUBE_PROXY se usa lo mismo que el Downloader para YouTube
// (YTDL_YOUTUBE_PROXY, o las de TikTok si vale "on"): si al Downloader le
// funciona, a la música también.
const DOWNLOADER_TRUTHY = new Set(['on', 'true', '1', 'si', 'sí', 'yes']);
function proxyListFrom(raw) {
    return String(raw || '').split(',').map((p) => p.trim()).filter((p) => p.includes(':')).map(normalizeProxy).filter(Boolean);
}
function configuredProxies() {
    const own = proxyListFrom(process.env.MUSIC_YOUTUBE_PROXY);
    if (own.length) return own;
    const downloader = String(process.env.YTDL_YOUTUBE_PROXY || '').trim();
    if (DOWNLOADER_TRUTHY.has(downloader.toLowerCase())) return proxyListFrom(process.env.YTDL_PROXY);
    return proxyListFrom(downloader);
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
//
// youtubei.js ya agrega al final `return process(n, sp, s)` (ver
// getNsigProcessorFn en sus Utils): el código es el CUERPO de una función, no
// un script suelto, así que se envuelve en una función que se llama al tiro.
function evaluatePlayerScript(data) {
    const code = `(function () {\n${data.output}\n})()`;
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

let ytLib = null; // módulo youtubei.js ya cargado (para Constants)
let clientPromise = null;
let clientCreatedAt = 0;

async function createClient() {
    const lib = await import('youtubei.js');
    ytLib = lib;
    const { Innertube, Platform, UniversalCache, Log } = lib;
    Platform.shim.eval = evaluatePlayerScript;
    // El parser imprime trazas enormes cada vez que YouTube estrena un nodo
    // que la librería no conoce; no afectan al resultado y ensucian los logs.
    if (Log && Log.setLevel && Log.Level) Log.setLevel(Log.Level.ERROR);
    const customFetch = getFetch();
    const cookie = parseCookies(process.env.MUSIC_YOUTUBE_COOKIE);
    const options = {
        retrieve_player: true,
        cache: new UniversalCache(false),
        fetch: customFetch,
        ...(cookie ? { cookie } : {}),
    };
    // Sesión real pedida a YouTube (visitorData de verdad): con una generada
    // en local, el cliente TV responde "The page needs to be reloaded". Si
    // pedirla falla, se cae a la local para que al menos la búsqueda siga.
    try {
        return await Innertube.create({ ...options, generate_session_locally: false });
    } catch (err) {
        console.warn('[Música] No se pudo pedir la sesión a YouTube, se genera en local:', err.message);
        return Innertube.create({ ...options, generate_session_locally: true });
    }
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

// Fallas de red con el proxy (lento, sin conexión): vale la pena otra IP.
const isNetworkError = (message) => /fetch failed|timeout|ECONNRESET|ECONNREFUSED|socket|UND_ERR/i.test(String(message || ''));

// Primera canción que sirva para `query`, o null si no hay ninguna. !play no
// deja elegir entre varias, así que se apuesta por la más relevante.
// Se busca en YouTube Music (resultados de canciones, mucho mejores) y, si
// falla la red, se cambia de IP y se reintenta ahí mismo: caer a la búsqueda
// de YouTube normal por un proxy lento trae videos que no son la canción.
// Opciones:
//   - exclude: videoIds que no sirven (ya probados).
//   - videosOnly: solo videos de YouTube normal (versiones con letra, audio,
//     subidas de fans: más fáciles de insertar que las del sello).
//   - embeddableOnly: con YOUTUBE_API_KEY, solo videos que se pueden insertar
//     en otra página (para el reproductor de YouTube del panel). Cuesta 1
//     unidad de cuota por búsqueda. Sin clave no se filtra.
async function searchSong(query, { exclude = [], videosOnly = false, embeddableOnly = false } = {}) {
    const skip = new Set(exclude);
    const candidates = [];
    const add = (song) => { if (song && !skip.has(song.videoId) && !candidates.some((c) => c.videoId === song.videoId)) candidates.push(song); };
    const wanted = embeddableOnly && dataApiKey() ? 8 : 1;
    let yt;
    for (let attempt = 0; !videosOnly && attempt < 2; attempt++) {
        const proxy = getProxy();
        try {
            yt = await getClient();
        } catch (err) {
            if (attempt === 0 && proxy && isNetworkError(err.message) && rotateProxy(proxy)) continue;
            throw new MusicSearchError(`No se pudo iniciar la sesión con YouTube: ${err.message}`);
        }
        try {
            const music = await yt.music.search(query, { type: 'song' });
            for (const item of music?.songs?.contents || []) {
                add(fromMusicItem(item));
                if (candidates.length >= wanted) break;
            }
            break;
        } catch (err) {
            if (attempt === 0 && proxy && isNetworkError(err.message) && rotateProxy(proxy)) {
                console.warn('[Música] Búsqueda en YouTube Music falló por red; probando con otra IP:', err.message);
                continue;
            }
            // YouTube Music a veces falla donde YouTube normal no: se sigue abajo.
            console.warn('[Música] Búsqueda en YouTube Music falló, se intenta en YouTube:', err.message);
            break;
        }
    }
    if (candidates.length < wanted) {
        try {
            yt = await getClient();
            const results = await yt.search(query, { type: 'video' });
            for (const video of results?.videos || []) {
                add(fromVideo(video));
                if (candidates.length >= wanted * 2) break;
            }
        } catch (err) {
            resetClient();
            if (!candidates.length) {
                // Sin YouTube por la vía de siempre: la API oficial, si hay clave.
                if (dataApiKey()) {
                    try {
                        return await searchWithDataApi(query, skip);
                    } catch (apiErr) {
                        throw new MusicSearchError(`Búsqueda en YouTube falló: ${err.message}; API oficial: ${apiErr.message}`);
                    }
                }
                throw new MusicSearchError(`Búsqueda en YouTube falló: ${err.message}`);
            }
        }
    }
    if (!candidates.length) return null;
    if (wanted === 1) return candidates[0];
    return firstEmbeddable(candidates);
}

// De una lista ya ordenada, la primera que se pueda insertar según la API
// oficial; si la API falla, la primera (mejor intentar que no sonar nada).
async function firstEmbeddable(candidates) {
    try {
        const allowed = await embeddableIds(candidates.map((c) => c.videoId));
        return candidates.find((c) => allowed.has(c.videoId)) || null;
    } catch (err) {
        console.warn('[Música] No se pudo consultar la API oficial de YouTube:', err.message);
        return candidates[0];
    }
}

// ── API oficial de YouTube (Data API v3) ────────────────────────────────
// Respaldo de la búsqueda si youtubei.js falla. Es opcional: la cuota gratis
// es de 10,000 unidades al día y cada búsqueda gasta ~101 (search.list 100 +
// videos.list 1), o sea unas 100 búsquedas diarias para toda la plataforma;
// por eso no va primero. YOUTUBE_API_KEY se saca de Google Cloud Console.
const DATA_API = 'https://www.googleapis.com/youtube/v3';
const dataApiKey = () => String(process.env.YOUTUBE_API_KEY || '').trim();

// "PT4M13S" -> 253
function isoDurationSeconds(iso) {
    const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(iso || ''));
    if (!m) return 0;
    const [, d, h, min, sec] = m.map((v) => Number(v) || 0);
    return d * 86400 + h * 3600 + min * 60 + sec;
}

async function dataApiGet(endpoint, params) {
    const url = new URL(`${DATA_API}/${endpoint}`);
    for (const [k, v] of Object.entries({ ...params, key: dataApiKey() })) url.searchParams.set(k, v);
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error?.message || `HTTP ${res.status}`);
    return body;
}

// Cuáles de estos videos se pueden insertar en otra página (1 unidad de cuota
// por hasta 50 ids).
async function embeddableIds(ids) {
    if (!ids.length) return new Set();
    const details = await dataApiGet('videos', { part: 'status', id: ids.slice(0, 50).join(',') });
    return new Set((details.items || []).filter((v) => v.status?.embeddable !== false && v.status?.privacyStatus !== 'private').map((v) => v.id));
}

async function searchWithDataApi(query, skip = new Set()) {
    const found = await dataApiGet('search', {
        part: 'snippet', type: 'video', videoCategoryId: '10', videoEmbeddable: 'true', maxResults: '8', q: query,
    });
    const ids = (found.items || []).map((i) => i?.id?.videoId).filter((id) => id && !skip.has(id));
    if (!ids.length) return null;
    const details = await dataApiGet('videos', { part: 'snippet,contentDetails,status', id: ids.join(',') });
    const byId = new Map((details.items || []).map((v) => [v.id, v]));
    for (const id of ids) {
        const v = byId.get(id);
        const durationSec = isoDurationSeconds(v?.contentDetails?.duration);
        if (!v || v.status?.embeddable === false || !isPlayableDuration(durationSec)) continue;
        if (v.snippet?.liveBroadcastContent && v.snippet.liveBroadcastContent !== 'none') continue;
        return {
            videoId: id,
            title: v.snippet?.title || 'Sin título',
            artist: String(v.snippet?.channelTitle || '').replace(/\s*-\s*Topic$/, ''),
            durationSec,
            albumArt: v.snippet?.thumbnails?.default?.url || '',
        };
    }
    return null;
}

// Canción para seguir sonando cuando la cola se vacía (reproducción
// automática): la "radio" de YouTube Music a partir de la última que sonó,
// saltando las que ya sonaron hace poco (`exclude`). null si no hay ninguna.
async function relatedSong(videoId, exclude = [], { embeddableOnly = false } = {}) {
    const skip = new Set([videoId, ...exclude]);
    const checkEmbed = embeddableOnly && dataApiKey();
    for (let attempt = 0; attempt < 2; attempt++) {
        const proxy = getProxy();
        try {
            const yt = await getClient();
            const panel = await yt.music.getUpNext(videoId, true);
            const songs = [];
            for (const item of panel?.contents || []) {
                const id = item?.video_id;
                const durationSec = Number(item?.duration?.seconds) || 0;
                if (!id || skip.has(id) || !isPlayableDuration(durationSec)) continue;
                songs.push({
                    videoId: id,
                    title: textOf(item.title) || 'Sin título',
                    artist: (item.artists || []).map((a) => a.name).filter(Boolean).join(', ') || textOf(item.author),
                    durationSec,
                    albumArt: smallestThumbnail(item.thumbnail),
                });
                if (!checkEmbed || songs.length >= 10) break;
            }
            if (!songs.length) return null;
            return checkEmbed ? firstEmbeddable(songs) : songs[0];
        } catch (err) {
            if (attempt === 0 && proxy && isNetworkError(err.message) && rotateProxy(proxy)) continue;
            throw new MusicSearchError(`No se pudo armar la reproducción automática: ${err.message}`);
        }
    }
    return null;
}

// videoId -> entrada de audio: { url, mimeType, contentLength, at } si se baja
// de googlevideo al servirla, o { file, mimeType, contentLength, at } si yt-dlp
// ya la bajó a disco (ver downloadWithYtDlp).
const audioUrlCache = new Map();

function forgetAudio(videoId) {
    const entry = audioUrlCache.get(videoId);
    audioUrlCache.delete(videoId);
    if (entry?.file) fs.rm(entry.file, { force: true }, () => {});
}

function rememberAudioUrl(videoId, entry) {
    const previous = audioUrlCache.get(videoId);
    if (previous?.file && previous.file !== entry.file) fs.rm(previous.file, { force: true }, () => {});
    audioUrlCache.delete(videoId); // al final del orden: es la más reciente
    audioUrlCache.set(videoId, { ...entry, at: Date.now() });
    const files = [...audioUrlCache].filter(([, e]) => e.file);
    for (const [id] of files.slice(0, Math.max(0, files.length - AUDIO_FILES_MAX))) forgetAudio(id);
    while (audioUrlCache.size > AUDIO_URL_CACHE_MAX) forgetAudio(audioUrlCache.keys().next().value);
}

function cachedAudioUrl(videoId) {
    const entry = audioUrlCache.get(videoId);
    if (!entry) return null;
    // Un archivo en disco no vence (solo sale por las más nuevas, ver
    // AUDIO_FILES_MAX), salvo que alguien lo haya borrado; una URL de
    // googlevideo sí.
    const stale = entry.file ? !fs.existsSync(entry.file) : Date.now() - entry.at > AUDIO_URL_TTL_MS;
    if (stale) {
        forgetAudio(videoId);
        return null;
    }
    entry.at = Date.now();
    return entry;
}

// Calidad del audio: el ancho de banda pasa dos veces (proxy -> servidor ->
// navegador), así que no se usa el mejor formato (~160 kbps, 4-5 MB por
// canción) sino el más liviano que llegue a esta tasa: Opus a ~70 kbps suena
// bien para música de fondo y deja la canción en 1.5-2 MB. MUSIC_AUDIO_KBPS
// lo cambia (por ejemplo 160 para la mejor calidad).
function targetBitrate() {
    const kbps = Number(process.env.MUSIC_AUDIO_KBPS);
    return (Number.isFinite(kbps) && kbps > 0 ? kbps : 64) * 1000;
}

// De una lista de formatos solo de audio, el más liviano que llegue a la tasa
// objetivo; si ninguno llega, el de mayor tasa. Opus en WebM primero
// (cualquier Chromium lo reproduce, incluida la fuente de navegador de OBS) y,
// si no hay, AAC en MP4.
function pickAudioFormat(formats, target = targetBitrate()) {
    const audioOnly = (formats || []).filter((f) => f && f.has_audio && !f.has_video && Number(f.bitrate) > 0);
    for (const container of ['audio/webm', 'audio/mp4']) {
        const list = audioOnly.filter((f) => String(f.mime_type || '').startsWith(container))
            .sort((a, b) => Number(a.bitrate) - Number(b.bitrate));
        if (!list.length) continue;
        return list.find((f) => Number(f.bitrate) >= target) || list[list.length - 1];
    }
    return null;
}

function chooseAudioFormat(info) {
    const picked = pickAudioFormat(info?.streaming_data?.adaptive_formats);
    if (picked) return picked;
    for (const format of ['webm', 'mp4']) {
        try {
            return info.chooseFormat({ type: 'audio', quality: 'best', format });
        } catch { /* ese formato no está: se prueba el siguiente */ }
    }
    return null;
}

// Descarga igual que youtubei.js (FormatUtils.download): con el parámetro
// &range= en la URL y no con la cabecera Range, en pedazos de 10 MB, con las
// cabeceras de youtube.com y el User-Agent del cliente que resolvió la URL.
// googlevideo acepta un byte pedido con la cabecera Range, pero rechaza (403)
// la descarga real hecha así.
const CHUNK_BYTES = 10 * 1024 * 1024;
const FALLBACK_STREAM_HEADERS = { accept: '*/*', origin: 'https://www.youtube.com', referer: 'https://www.youtube.com' };
const DESKTOP_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function streamUserAgent(client) {
    return ytLib?.Constants?.CLIENTS?.[client]?.USER_AGENT || DESKTOP_USER_AGENT;
}

function randomCpn() {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let out = '';
    for (const b of crypto.randomBytes(16)) out += alphabet[b % alphabet.length];
    return out;
}

// Tamaño total: el del formato o, si no vino, el `clen` de la propia URL.
function contentLengthOf(format, url) {
    const fromFormat = Number(format?.content_length);
    if (Number.isFinite(fromFormat) && fromFormat > 0) return fromFormat;
    try {
        const clen = Number(new URL(url).searchParams.get('clen'));
        return Number.isFinite(clen) && clen > 0 ? clen : null;
    } catch {
        return null;
    }
}

function fetchChunk(entry, start, end, signal) {
    // Con yt-dlp se usan exactamente las cabeceras que él indica para ese
    // formato (http_headers); con youtubei.js, las de youtube.com + el
    // User-Agent del cliente.
    const headers = entry.headers
        ? { ...entry.headers }
        : { ...(ytLib?.Constants?.STREAM_HEADERS || FALLBACK_STREAM_HEADERS), 'user-agent': entry.userAgent };
    const cpn = entry.cpn ? `&cpn=${entry.cpn}` : '';
    return getFetch()(`${entry.url}${cpn}&range=${start}-${end}`, { headers, signal });
}

async function discard(res) {
    try { await res.body?.cancel(); } catch { /* nada que cerrar */ }
}

// ¿La URL sirve de verdad? Se pide igual que en la descarga real el primer KB
// y también el último: a los clientes que exigen PO token (IOS, WEB)
// googlevideo les sirve el principio del archivo pero responde 403 más
// adelante, así que probar solo el inicio no alcanza.
function probeRanges(total) {
    const first = [0, Math.min(1023, total - 1)];
    if (total <= 2048) return [first];
    return [first, [total - 1024, total - 1]];
}

// null si sirve; si no, el motivo (status y rango) para el log.
async function probeAudioUrl(entry) {
    for (const [start, end] of probeRanges(entry.contentLength)) {
        const res = await fetchChunk(entry, start, end);
        await discard(res);
        if (!res.ok) return `googlevideo respondió ${res.status} al rango ${start}-${end}`;
    }
    return null;
}

// Cabecera Range del navegador -> { start, end } dentro de [0, total), null si
// no pidió rango, o 'invalid' si el rango no se puede servir (416).
function parseRange(header, total) {
    if (!header) return null;
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
    if (!match || (!match[1] && !match[2])) return 'invalid';
    let start;
    let end;
    if (!match[1]) {
        start = Math.max(0, total - Number(match[2]));
        end = total - 1;
    } else {
        start = Number(match[1]);
        end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
    }
    if (start >= total || start > end) return 'invalid';
    return { start, end };
}

// Fallas que dependen de la IP y que otra IP puede resolver:
//   - "Sign in to confirm you're not a bot": YouTube desconfía de la IP.
//   - Bloqueo por país ("blocked due to the claimed content", "not available
//     in your country"): con proxies sin país fijo, otra IP puede caer en un
//     país donde sí se puede.
//   - Fallas de red del proxy (lento, conexión cortada).
//   - 403 de googlevideo: con un proxy que no mantiene la IP de la sesión, la
//     URL ya no corresponde a la IP que la baja.
const IP_FAILURE_RE = /LOGIN_REQUIRED|not a bot|claimed content|in your country|fetch failed|timeout|ECONNRESET|UND_ERR|\b403\b/i;
const isIpFailure = (failures) => failures.some((f) => IP_FAILURE_RE.test(f));

// Cuántas IPs nuevas se prueban por canción antes de rendirse.
function maxRotations() {
    const n = Number(process.env.MUSIC_YOUTUBE_PROXY_ROTATIONS);
    return Number.isInteger(n) && n >= 0 ? Math.min(n, 10) : 4;
}

// ── yt-dlp ──────────────────────────────────────────────────────────────
// El mismo binario que usa el Downloader (lo baja scripts/download-ytdlp.js en
// cada npm install). yt-dlp se actualiza casi a diario contra los cambios de
// YouTube (clientes que siguen sirviendo, PO token, descifrado), así que se
// prueba primero; youtubei.js queda de respaldo. Igual que en el Downloader,
// yt-dlp baja el archivo completo él mismo (a una carpeta temporal) y este
// servidor lo sirve desde el disco: pedirle solo la URL y bajarla aparte daba
// 403 de googlevideo (la URL va atada a la IP y a la forma de pedirla que solo
// yt-dlp conoce).
const YTDLP_BIN = path.join(__dirname, 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const YTDLP_TIMEOUT_MS = 2 * 60 * 1000;

// Cookies para yt-dlp (formato cookies.txt): MUSIC_YOUTUBE_COOKIE si viene en
// ese formato, si no las del Downloader (YTDL_YOUTUBE_COOKIES). Se escriben a
// un archivo temporal una sola vez.
let ytDlpCookiesFile;
function ytDlpCookiesPath() {
    if (ytDlpCookiesFile !== undefined) return ytDlpCookiesFile;
    ytDlpCookiesFile = null;
    const raw = [process.env.MUSIC_YOUTUBE_COOKIE, process.env.YTDL_YOUTUBE_COOKIES]
        .map((v) => String(v || '').replace(/\\n/g, '\n').trim())
        .find((v) => v.includes('\t'));
    if (!raw) return null;
    try {
        const file = path.join(os.tmpdir(), `tkc-music-cookies-${process.pid}.txt`);
        fs.writeFileSync(file, `${raw}\n`, { mode: 0o600 });
        ytDlpCookiesFile = file;
    } catch (err) {
        console.warn('[Música] No se pudieron preparar las cookies para yt-dlp:', err.message);
    }
    return ytDlpCookiesFile;
}

function runYtDlp(args) {
    return new Promise((resolve, reject) => {
        execFile(YTDLP_BIN, args, { timeout: YTDLP_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (!err) return resolve(stdout);
            // La última línea "ERROR: ..." es el motivo útil; nunca se incluye
            // la línea de comandos (lleva la contraseña del proxy).
            const lines = String(stderr || '').split('\n').map((l) => l.trim()).filter(Boolean);
            const reason = [...lines].reverse().find((l) => l.startsWith('ERROR:')) || lines[lines.length - 1]
                || (err.killed ? 'tardó demasiado' : `código ${err.code}`);
            reject(new Error(reason
                .replace(/^ERROR:\s*(\[youtube\]\s*[\w-]+:\s*)?/, '')
                .replace(/\s*Use --cookies[\s\S]*$/, '') // ayuda de yt-dlp: no aporta en el log
                .slice(0, 300)));
        });
    });
}

// Formato que se le pide a yt-dlp: solo audio, el más liviano que llegue a la
// tasa objetivo (mismo criterio que pickAudioFormat), Opus/WebM antes que
// AAC/MP4 y sin las pistas "-drc"; si nada cumple, el mejor audio que haya.
function ytDlpFormatSelector(kbps = targetBitrate() / 1000) {
    const plain = '[vcodec=none][format_id!*=drc]';
    return [
        `wa[ext=webm][abr>=${kbps}]${plain}`,
        `wa[ext=m4a][abr>=${kbps}]${plain}`,
        `ba[ext=webm]${plain}`,
        `ba[ext=m4a]${plain}`,
        'ba',
    ].join('/');
}

const MIME_BY_EXT = { webm: 'audio/webm', m4a: 'audio/mp4', mp4: 'audio/mp4', opus: 'audio/ogg', ogg: 'audio/ogg', mp3: 'audio/mpeg' };

// Bajadas en curso: si dos pedidos llegan a la vez por la misma canción
// (el aviso de "siguiente" y el reproductor), se baja una sola vez.
const downloadsInFlight = new Map();

function downloadWithYtDlp(videoId) {
    const pending = downloadsInFlight.get(videoId);
    if (pending) return pending;
    const job = (async () => {
        if (!fs.existsSync(YTDLP_BIN)) throw new Error('yt-dlp no está instalado');
        fs.mkdirSync(AUDIO_DIR, { recursive: true });
        // Nombre único por intento: un intento fallido no deja basura que el
        // siguiente confunda con la canción.
        const base = `${videoId}-${crypto.randomBytes(4).toString('hex')}`;
        const args = [
            '-f', ytDlpFormatSelector(),
            '-o', path.join(AUDIO_DIR, `${base}.%(ext)s`),
            '--print', 'after_move:filepath',
            '--no-playlist', '--no-warnings', '--no-part', '--no-mtime', '--no-cache-dir',
            '--retries', '3', '--fragment-retries', '3',
            '--max-filesize', '40M',
        ];
        const proxy = getProxy();
        if (proxy) args.push('--proxy', proxy);
        const cookies = ytDlpCookiesPath();
        if (cookies) args.push('--cookies', cookies);
        args.push('--', `https://www.youtube.com/watch?v=${videoId}`);
        let file;
        try {
            const out = String(await runYtDlp(args)).trim().split('\n').filter(Boolean);
            file = out[out.length - 1];
            const size = file ? fs.statSync(file).size : 0;
            if (!size) throw new Error('yt-dlp no dejó ningún archivo');
            const ext = path.extname(file).slice(1).toLowerCase();
            return { file, client: 'yt-dlp', mimeType: MIME_BY_EXT[ext] || 'audio/webm', contentLength: size };
        } catch (err) {
            for (const name of fs.readdirSync(AUDIO_DIR)) {
                if (name.startsWith(base)) fs.rm(path.join(AUDIO_DIR, name), { force: true }, () => {});
            }
            throw err;
        }
    })();
    downloadsInFlight.set(videoId, job);
    job.then(() => downloadsInFlight.delete(videoId), () => downloadsInFlight.delete(videoId));
    return job;
}

// Al arrancar se borra lo que haya quedado de un proceso anterior: la caché
// vive en memoria y esos archivos ya no los conoce nadie.
try { fs.rmSync(AUDIO_DIR, { recursive: true, force: true }); } catch { /* no había nada */ }

async function tryResolveAudioUrl(videoId) {
    const failures = [];
    try {
        return { entry: await downloadWithYtDlp(videoId), failures };
    } catch (err) {
        failures.push(`yt-dlp: ${err.message}`);
    }
    const yt = await getClient();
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
            const contentLength = url ? contentLengthOf(format, url) : null;
            if (!url || !contentLength) {
                failures.push(`${client}: URL de audio incompleta`);
                continue;
            }
            const entry = {
                url,
                client,
                userAgent: streamUserAgent(client),
                cpn: randomCpn(),
                mimeType: String(format.mime_type || 'audio/webm').split(';')[0],
                contentLength,
            };
            const rejected = await probeAudioUrl(entry);
            if (rejected) {
                failures.push(`${client}: ${rejected}`);
                continue;
            }
            return { entry, failures };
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
        if (!proxy || !isIpFailure(failures) || attempt === rotations) break;
        if (!rotateProxy(proxy)) break;
        console.warn(`[Música] La IP del proxy no sirvió (verificación, país o red); probando con otra (${attempt + 1}/${rotations}).`);
    }
    // Ningún cliente sirvió: la sesión puede haber quedado vieja.
    resetClient();
    throw new MusicStreamError(`No se pudo obtener el audio de ${videoId} (${failures.join(' | ')})`);
}

// Sirve el rango que pidió el navegador (o el archivo entero) bajándolo de
// googlevideo en pedazos. Devuelve { status, headers, body (Readable o null),
// abort }. El primer pedazo se pide antes de responder: si la URL guardada
// venció (403, o la IP del proxy cambió), se resuelve una nueva una sola vez.
function openAudioFile(entry, rangeHeader) {
    const total = entry.contentLength;
    const range = parseRange(rangeHeader, total);
    if (range === 'invalid') {
        return { status: 416, headers: { 'content-range': `bytes */${total}` }, body: null, mimeType: entry.mimeType, abort() {} };
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : total - 1;
    const body = fs.createReadStream(entry.file, { start, end });
    const headers = { 'content-length': String(end - start + 1), 'accept-ranges': 'bytes' };
    if (range) headers['content-range'] = `bytes ${start}-${end}/${total}`;
    return { status: range ? 206 : 200, headers, body, mimeType: entry.mimeType, abort: () => body.destroy() };
}

async function openAudioStream(videoId, rangeHeader) {
    let entry = await resolveAudioUrl(videoId);
    if (entry.file) return openAudioFile(entry, rangeHeader);
    for (let attempt = 0; ; attempt++) {
        const total = entry.contentLength;
        const range = parseRange(rangeHeader, total);
        if (range === 'invalid') {
            return { status: 416, headers: { 'content-range': `bytes */${total}` }, body: null, mimeType: entry.mimeType, abort() {} };
        }
        const start = range ? range.start : 0;
        const end = range ? range.end : total - 1;
        const controller = new AbortController();
        const firstEnd = Math.min(end, start + CHUNK_BYTES - 1);
        let first;
        try {
            first = await fetchChunk(entry, start, firstEnd, controller.signal);
        } catch (err) {
            throw new MusicStreamError(`googlevideo no respondió: ${err.message}`);
        }
        if (!first.ok) {
            await discard(first);
            if (attempt === 0) {
                forgetAudio(videoId);
                entry = await resolveAudioUrl(videoId);
                if (entry.file) return openAudioFile(entry, rangeHeader);
                continue;
            }
            throw new MusicStreamError(`googlevideo respondió ${first.status} (cliente ${entry.client})`);
        }
        const current = entry;
        async function* chunks() {
            for await (const part of first.body) yield Buffer.from(part);
            for (let pos = firstEnd + 1; pos <= end; pos += CHUNK_BYTES) {
                const res = await fetchChunk(current, pos, Math.min(end, pos + CHUNK_BYTES - 1), controller.signal);
                if (!res.ok) {
                    await discard(res);
                    throw new MusicStreamError(`googlevideo respondió ${res.status} a mitad de la canción`);
                }
                for await (const part of res.body) yield Buffer.from(part);
            }
        }
        const headers = { 'content-length': String(end - start + 1), 'accept-ranges': 'bytes' };
        if (range) headers['content-range'] = `bytes ${start}-${end}/${total}`;
        return {
            status: range ? 206 : 200,
            headers,
            body: Readable.from(chunks(), { objectMode: false }),
            mimeType: entry.mimeType,
            abort: () => controller.abort(),
        };
    }
}

module.exports = {
    MAX_SONG_SECONDS,
    searchSong,
    relatedSong,
    resolveAudioUrl,
    openAudioStream,
    MusicSearchError,
    MusicStreamError,
    // Para las pruebas.
    _internal: { fromMusicItem, fromVideo, smallestThumbnail, isPlayableDuration, evaluatePlayerScript, normalizeProxy, withNewSession, parseCookies, parseRange, contentLengthOf, rememberAudioUrl, pickAudioFormat, probeRanges, STREAM_CLIENTS, isIpFailure, isNetworkError, ytDlpFormatSelector, downloadWithYtDlp, isoDurationSeconds, searchWithDataApi, embeddableIds, AUDIO_DIR, configuredProxies },
};
