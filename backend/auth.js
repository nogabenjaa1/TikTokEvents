// ==========================================
// AUTENTICACIÓN: keys de licencia, hashing, JWT, y los middlewares
// que las validan (tanto para rutas HTTP como para sockets de Socket.io).
// ==========================================
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('./db');

const JWT_SECRET = process.env.JWT_SECRET;
const KEY_HASH_SECRET = process.env.KEY_HASH_SECRET;

if (!JWT_SECRET || !KEY_HASH_SECRET) {
    throw new Error('Faltan JWT_SECRET y/o KEY_HASH_SECRET en las variables de entorno (backend/.env)');
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DURATIONS_MS = { day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS, annual: 365 * DAY_MS, lifetime: null, trial: 7 * DAY_MS };
const LIFETIME_JWT_EXPIRY = '365d'; // las licencias lifetime igual reautentican una vez al año
// Al verificar se fija el algoritmo en vez de aceptar el que declare el propio token.
const JWT_ALGORITHMS = ['HS256'];

// La key ya tiene entropía criptográfica propia, así que alcanza con un HMAC
// (más simple y liviano que bcrypt, que está pensado para passwords humanas).
function hashKey(key) {
    return crypto.createHmac('sha256', KEY_HASH_SECRET).update(key).digest('hex');
}

function keyPrefix(key) {
    return key.slice(0, 8);
}

// Mismo formato "legible" que ya usaba la prueba gratis (alias-FREE7DAY-hash,
// ver server.js): alias-ETIQUETA-hash. Se usa al rotar la key de una
// licencia que pasa de prueba/nivel anterior a un plan pago (ver
// /api/payments/webhook) — el alias y la etiqueta son cosméticos, la
// entropía real vive en el sufijo aleatorio de 72 bits.
function sanitizeAlias(alias) {
    return String(alias || '').trim().slice(0, 40).replace(/[^a-zA-Z0-9_-]/g, '');
}

// El alias se limpia igual que el de la prueba gratis (sanitizeAlias, tras
// quitarle los acentos): el usuario de una licencia creada por el admin es
// texto libre ("María López") y en la key acabaría con espacios o acentos, que
// no sirven para pegarla ni para la URL del overlay. Si no queda nada útil,
// 'user'. Para los alias que ya eran válidos (todos los de prueba y compra)
// no cambia nada.
function generateLabeledKey(alias, label) {
    const plain = String(alias || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const cleanAlias = sanitizeAlias(plain).toLowerCase() || 'user';
    return `${cleanAlias}-${label}-${crypto.randomBytes(9).toString('base64url')}`;
}

function computeExpiresAt(licenseType, fromMs = Date.now()) {
    const delta = DURATIONS_MS[licenseType];
    return delta === null || delta === undefined ? null : fromMs + delta;
}

function isLicenseValid(row) {
    if (!row || row.revoked) return false;
    if (row.expires_at !== null && row.expires_at <= Date.now()) return false;
    return true;
}

// Un solo dispositivo activo por licencia: cada JWT lleva un sessionId (sid)
// generado en el login, y solo es válido mientras coincida con el
// session_id guardado en la DB — que cualquier login posterior, desde
// cualquier dispositivo, pisa. Cambiar de dispositivo funciona siempre;
// usar dos en simultáneo, no: el segundo login invalida al primero de inmediato.
function generateSessionId() {
    return crypto.randomBytes(16).toString('hex');
}

function signSession(row, sessionId) {
    const payload = { typ: 'session', sub: row.id, sid: sessionId, username: row.username, isAdmin: !!row.is_admin, licenseType: row.license_type };
    const expiresIn = row.expires_at === null
        ? LIFETIME_JWT_EXPIRY
        : Math.max(60, Math.floor((row.expires_at - Date.now()) / 1000)); // al menos 60s para evitar tokens ya vencidos
    return jwt.sign(payload, JWT_SECRET, { expiresIn });
}

function verifySession(token) {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: JWT_ALGORITHMS }); // lanza si es inválido/expiró
    // Los tokens de otro uso (p. ej. el `state` de Spotify, que se firma con el
    // mismo secreto) no son una sesión. Los emitidos antes de existir `typ` no lo llevan.
    if (decoded.typ && decoded.typ !== 'session') throw new Error('Tipo de token inválido');
    return decoded;
}

// El `state` del OAuth de Spotify (ver /api/spotify/connect y /callback en
// server.js): viaja por una redirección de navegador de ida y vuelta por
// afuera de nuestro dominio, así que no puede llevar la licencia en claro
// (cualquiera podría armar un callback falso apuntando a otra licencia) —
// va firmada y vence rápido (5 min alcanza de sobra para el ida-y-vuelta
// real a accounts.spotify.com).
function signSpotifyState(licenseId) {
    return jwt.sign({ typ: 'spotify_state', licenseId }, JWT_SECRET, { expiresIn: '5m' });
}

function verifySpotifyState(state) {
    const decoded = jwt.verify(state, JWT_SECRET, { algorithms: JWT_ALGORITHMS }); // lanza si es inválido/expiró
    // Una sesión (que dura meses) no vale como `state` aunque esté bien firmada.
    if (decoded.typ !== 'spotify_state' || !decoded.licenseId) throw new Error('Tipo de token inválido');
    return decoded.licenseId;
}

// Pase para escuchar UNA canción de la cola de !play (ver /api/music/stream
// en server.js): el <audio> del panel o del overlay no puede mandar
// cabeceras, así que el permiso viaja en la URL. Por eso no es la sesión ni
// la clave del overlay, sino un token que solo sirve para ese video y vence
// solo (6 h cubre de sobra una canción, aunque se pause un buen rato).
function signMusicStreamToken(licenseId, videoId) {
    return jwt.sign({ typ: 'music_stream', licenseId, videoId }, JWT_SECRET, { expiresIn: '6h' });
}

function verifyMusicStreamToken(token) {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: JWT_ALGORITHMS }); // lanza si es inválido/expiró
    // Una sesión (que dura meses) no vale como pase aunque esté bien firmada.
    if (decoded.typ !== 'music_stream' || !decoded.licenseId || !decoded.videoId) throw new Error('Tipo de token inválido');
    return { licenseId: decoded.licenseId, videoId: decoded.videoId };
}

// Re-valida contra la DB (no solo la firma del JWT): cubre licencia
// revocada/expirada Y sesión reemplazada por otro dispositivo. `reason`
// permite distinguir "te desconectaron de otro lado" de "licencia inválida"
// en el mensaje que ve el usuario. Deja pasar las excepciones de jwt.verify
// (token roto/vencido) tal como antes — los callers ya las atrapan.
async function checkTokenStatus(token) {
    const decoded = verifySession(token);
    // Sin las columnas JSON: esto corre en cada petición y cada conexión (ver
    // LICENSE_CORE_COLUMNS en db.js).
    const row = await db.findCoreById(decoded.sub);
    if (!isLicenseValid(row)) return { row: null, sessionId: null, reason: 'invalid' };
    // Comparación directa (no un "if row.session_id existe"): así un logout
    // explícito (que deja session_id en null) también mata cualquier token
    // viejo, en vez de dejarlo pasar por "no hay restricción todavía".
    // Excepción: licencias "todopoderosas" (multi_device) no tienen esta
    // restricción en absoluto — cualquier token emitido para ellas sigue
    // sirviendo, se usen simultáneamente en la cantidad de dispositivos que sea.
    if (!row.multi_device && decoded.sid !== row.session_id) return { row: null, sessionId: null, reason: 'session_replaced' };
    return { row, sessionId: decoded.sid, reason: null };
}

async function resolveFromToken(token) {
    return (await checkTokenStatus(token)).row;
}

async function resolveFromRawKey(key) {
    const row = await db.findCoreByKeyHash(hashKey(key));
    if (!isLicenseValid(row)) return null;
    return row;
}

// ── Token del overlay de OBS ───────────────────────────────
// El enlace del overlay se pega en OBS o TikTok LIVE Studio, y ahí se ve
// completo (el cuadro de propiedades de OBS, una captura, una pantalla
// compartida). Si llevara la clave de licencia, ver el enlace sería poder
// iniciar sesión como el streamer. Este token, en cambio, solo abre el socket
// del overlay —que únicamente recibe— y no sirve para iniciar sesión. Se
// deriva de la licencia y del hash de su PRIMERA clave (overlay_key_hash, ver
// db.js): regenerar la clave o una compra que la rota ya no rompe los enlaces
// que están en OBS. Para invalidarlos, el streamer renueva SOLO sus enlaces:
// cada renovación suma uno a `overlay_epoch` (ver /api/auth/rotate-overlay-key).
const OVERLAY_TOKEN_PREFIX = 'ovl.';
const OVERLAY_TOKEN_RE = /^ovl\.([\w-]{1,64})\.([A-Za-z0-9_-]{32})$/;

function overlayTokenFor(row) {
    // Época 0 (nunca renovado) no la incluye: así los enlaces que ya se copiaron a
    // OBS antes de existir la renovación siguen valiendo.
    const epoch = Number(row.overlay_epoch) || 0;
    const keyHash = row.overlay_key_hash || row.key_hash;
    const material = epoch > 0 ? `overlay:${row.id}:${keyHash}:${epoch}` : `overlay:${row.id}:${keyHash}`;
    const mac = crypto.createHmac('sha256', KEY_HASH_SECRET).update(material).digest('base64url').slice(0, 32);
    return `${OVERLAY_TOKEN_PREFIX}${row.id}.${mac}`;
}

async function resolveFromOverlayToken(token) {
    const match = OVERLAY_TOKEN_RE.exec(String(token || ''));
    if (!match) return null;
    const row = await db.findCoreById(match[1]);
    if (!isLicenseValid(row)) return null;
    const expected = Buffer.from(overlayTokenFor(row));
    const given = Buffer.from(token);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
    return row;
}

// ── Token del explorador del Radar ─────────────────────────
// Va dentro del explorador que descarga cada licencia (ver routes/radar.js) y
// solo sirve para reportar huevos. Se deriva de la clave actual: regenerarla lo
// invalida.
const RADAR_TOKEN_RE = /^rdr\.([\w-]{1,64})\.([A-Za-z0-9_-]{32})$/;

function radarTokenFor(row) {
    const mac = crypto.createHmac('sha256', KEY_HASH_SECRET).update(`radar:${row.id}:${row.key_hash}`).digest('base64url').slice(0, 32);
    return `rdr.${row.id}.${mac}`;
}

async function resolveFromRadarToken(token) {
    const match = RADAR_TOKEN_RE.exec(String(token || ''));
    if (!match) return null;
    const row = await db.findCoreById(match[1]);
    if (!isLicenseValid(row)) return null;
    const expected = Buffer.from(radarTokenFor(row));
    const given = Buffer.from(token);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
    return row;
}

// ── Middleware HTTP (Express) ──────────────────────────────
async function requireAuth(req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ success: false, error: 'No autenticado' });

    try {
        const { row, reason, sessionId } = await checkTokenStatus(token);
        if (!row) {
            // "session_replaced" cubre tanto un logout propio como que la
            // licencia se usó desde otro dispositivo — no sabemos cuál sin
            // guardar más historial, así que el mensaje queda neutral.
            const message = reason === 'session_replaced'
                ? 'Tu sesión ya no es válida. Inicia sesión de nuevo.'
                : 'Licencia inválida, revocada o expirada';
            return res.status(401).json({ success: false, error: message });
        }
        req.license = row;
        req.isAdmin = !!row.is_admin;
        req.sessionId = sessionId;
        next();
    } catch {
        res.status(401).json({ success: false, error: 'Token inválido' });
    }
}

function requireAdmin(req, res, next) {
    if (!req.isAdmin) return res.status(403).json({ success: false, error: 'Requiere licencia de administrador' });
    next();
}


// ── Middleware Socket.io ───────────────────────────────────
// Acepta DOS formas de autenticar en el handshake:
//   auth.token       -> JWT de una sesión ya logueada (ventana de control),
//                       sujeto a la restricción de un solo dispositivo.
//   auth.licenseKey  -> lo usa el overlay embebido en OBS, que no puede loguearse
//                       interactivamente: el token de solo lectura (ver
//                       overlayTokenFor) o, en los enlaces anteriores, la key
//                       cruda. El overlay queda a propósito EXENTO de la
//                       restricción de dispositivo único: corre en paralelo al
//                       panel de control por diseño, no es "otro dispositivo humano".
async function socketAuthMiddleware(socket, next) {
    const { token, licenseKey } = socket.handshake.auth || {};

    try {
        let row = null;
        if (token) {
            const status = await checkTokenStatus(token);
            row = status.row;
            socket.sessionId = status.sessionId;
            socket.authMethod = 'jwt';
        } else if (typeof licenseKey === 'string' && licenseKey.length > 0 && licenseKey.length <= 300) {
            if (licenseKey.startsWith(OVERLAY_TOKEN_PREFIX)) {
                row = await resolveFromOverlayToken(licenseKey);
                socket.authMethod = 'overlay';
            } else if (process.env.OVERLAY_LEGACY_KEYS !== 'off') {
                // Enlaces de overlay anteriores, que llevan la clave de licencia
                // (y con ella permiten todo). Se apagan con OVERLAY_LEGACY_KEYS=off
                // cuando ya nadie los use.
                row = await resolveFromRawKey(licenseKey);
                socket.authMethod = 'key';
            }
        }

        if (!row) return next(new Error('unauthorized'));

        socket.licenseId = row.id;
        socket.isAdmin = !!row.is_admin;
        socket.licenseUsername = row.username;
        socket.licenseType = row.license_type;
        next();
    } catch {
        next(new Error('unauthorized'));
    }
}

module.exports = {
    hashKey, keyPrefix, computeExpiresAt, isLicenseValid, sanitizeAlias, generateLabeledKey,
    generateSessionId, signSession, verifySession, signSpotifyState, verifySpotifyState, signMusicStreamToken, verifyMusicStreamToken, checkTokenStatus, resolveFromToken, resolveFromRawKey,
    overlayTokenFor, resolveFromOverlayToken, OVERLAY_TOKEN_PREFIX,
    radarTokenFor, resolveFromRadarToken,
    requireAuth, requireAdmin, socketAuthMiddleware,
};
