// Rutas del Radar de huevos (ver lib/radar.js). Reciben lo que necesitan por
// parámetro, igual que routes/system.js, para probarlas sin base de datos.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { zipStore } = require('../lib/zipStore');

const SCOUT_DIR = path.join(__dirname, '..', 'radar-scout');
const SCOUT_FILES = ['explorador.py', 'iniciar.bat', 'requirements.txt', 'LEEME.txt'];
const ACCESS_CACHE_MS = 30 * 1000;
const ACCESS_CACHE_MAX = 5000;

const limiter = (windowMs, max) => rateLimit({ windowMs, max, standardHeaders: true, legacyHeaders: false, message: { success: false, error: 'Demasiadas peticiones. Espera un momento.' } });

function registerRadarRoutes(app, { auth, radar, publicUrl }) {
    // La página pregunta cada pocos segundos y el explorador reporta igual de
    // seguido: la licencia se comprueba en la base como mucho cada 30 s.
    const cache = new Map();
    const cached = async (key, load) => {
        const id = crypto.createHash('sha256').update(key).digest('base64');
        const hit = cache.get(id);
        if (hit && hit.until > Date.now()) return hit.value;
        const value = await load();
        if (cache.size >= ACCESS_CACHE_MAX) cache.clear();
        cache.set(id, { value, until: Date.now() + ACCESS_CACHE_MS });
        return value;
    };
    const bearer = (req) => {
        const header = req.headers.authorization || '';
        return header.startsWith('Bearer ') ? header.slice(7) : '';
    };

    // Pública: sin sesión (o con una vencida) se ve la versión gratis.
    app.get('/api/radar/feed', limiter(60 * 1000, 120), async (req, res) => {
        const token = bearer(req);
        let full = false;
        if (token) {
            try { full = await cached(`s:${token}`, async () => !!(await auth.checkTokenStatus(token)).row); } catch { full = false; }
        }
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, ...radar.feed({ full }) });
    });

    app.post('/api/radar/report', limiter(60 * 1000, 90), async (req, res) => {
        const token = bearer(req);
        let licenseId = null;
        try {
            if (token) licenseId = await cached(`r:${token}`, async () => (await auth.resolveFromRadarToken(token))?.id || null);
        } catch (err) {
            console.error('[Radar] No se pudo comprobar la licencia:', err.message);
            return res.status(503).json({ success: false, error: 'No se pudo comprobar tu licencia. Se reintenta solo.' });
        }
        if (!licenseId) return res.status(401).json({ success: false, error: 'Tu licencia venció o cambió. Descarga de nuevo el explorador desde el radar.' });
        const result = radar.report(licenseId, req.body);
        if (!result.ok) return res.status(400).json({ success: false, error: result.error });
        res.json({ success: true, accepted: result.accepted });
    });

    app.post('/api/radar/gone/:id', auth.requireAuth, limiter(60 * 1000, 30), (req, res) => {
        const { removed } = radar.markGone(req.params.id, req.license.id, { isAdmin: req.isAdmin });
        res.json({ success: true, removed });
    });

    // El explorador, ya configurado con el token de quien lo descarga (que solo
    // sirve para reportar: con él no se puede iniciar sesión).
    app.get('/api/radar/scout.zip', auth.requireAuth, limiter(15 * 60 * 1000, 20), (req, res) => {
        const config = {
            servidor: publicUrl || `${req.protocol}://${req.get('host')}`,
            token: auth.radarTokenFor(req.license),
            juegos: [...radar.placeIds],
        };
        const files = SCOUT_FILES.map((name) => ({ name: `explorador-radar/${name}`, data: fs.readFileSync(path.join(SCOUT_DIR, name)) }));
        files.push({ name: 'explorador-radar/config.json', data: JSON.stringify(config, null, 2) });
        res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="explorador-radar.zip"', 'Cache-Control': 'no-store' });
        res.send(zipStore(files));
    });
}

module.exports = { registerRadarRoutes };
