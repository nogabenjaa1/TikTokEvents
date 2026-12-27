// RADAR de huevos (Roblox, "Steal an Egg" / "Roba un Huevo"): qué huevos
// valiosos hay ahora mismo y en qué servidor público están.
//
// De dónde salen los datos: Roblox no publica lo que hay DENTRO de un servidor,
// así que alguien tiene que estar ahí mirando. Lo hacen los exploradores
// (backend/radar-scout): un programa que corre en la PC de quien ya está
// jugando, lee su propia pantalla (OCR) y el registro que Roblox escribe en su
// disco (ahí está el id del servidor). No inyecta nada en el juego. Cada
// jugador con el explorador abierto suma un servidor al radar.
//
// Todo vive en memoria a propósito: un avistamiento dura un par de minutos, así
// que no vale la pena guardarlo, y tras un reinicio se llena solo.
const crypto = require('crypto');

const RARITIES = ['common', 'uncommon', 'rare', 'epic', 'legendary', 'mythic', 'cosmic', 'secret', 'divine', 'eternal'];

const SIGHTING_TTL_MS = 3 * 60 * 1000; // sin que nadie lo vuelva a ver
const SCOUT_TTL_MS = 60 * 1000; // el explorador late cada 20 s
const TOMBSTONE_MS = 5 * 60 * 1000; // un huevo retirado no vuelve por los mismos que lo reportaron
const GONE_VOTES = 2;
const MAX_EGGS_PER_REPORT = 40;
const MAX_ACTIVE_PER_SOURCE = 60;
const MAX_SIGHTINGS = 2000;
const MAX_VALUE = 1e21;

const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Id del juego según fuentes de la comunidad (roblox.com/games/107778070777162).
// RADAR_PLACE_IDS lo cambia; admite varios separados por coma.
const DEFAULT_PLACE_IDS = ['107778070777162'];

function parsePlaceIds(raw) {
    const ids = String(raw || '').split(',').map((s) => s.trim()).filter((s) => /^\d{1,20}$/.test(s));
    return ids.length ? ids : DEFAULT_PLACE_IDS;
}

function parseFreeMax(raw) {
    const n = Number(raw);
    return raw !== undefined && raw !== '' && Number.isFinite(n) && n >= 0 ? n : 10e9;
}

function cleanName(value) {
    if (typeof value !== 'string') return '';
    return value.normalize('NFKC').replace(/[^\p{L}\p{N} '\-.]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}

function cleanEgg(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const name = cleanName(raw.name);
    const value = typeof raw.value === 'number' ? raw.value : NaN;
    if (!name || !Number.isFinite(value) || value <= 0 || value > MAX_VALUE) return null;
    return { name, value, rarity: RARITIES.includes(raw.rarity) ? raw.rarity : null };
}

function joinUrl(placeId, jobId) {
    return `roblox://experiences/start?placeId=${placeId}&gameInstanceId=${jobId}`;
}

class Radar {
    constructor({ placeIds = DEFAULT_PLACE_IDS, freeMax = 10e9, now = Date.now } = {}) {
        this.placeIds = new Set(placeIds);
        this.freeMax = freeMax;
        this.now = now;
        this.sightings = new Map();
        this.scouts = new Map(); // fuente -> { at, jobId }
        this.tombstones = new Map(); // id -> { until, sources }
    }

    prune() {
        const t = this.now();
        for (const [id, s] of this.sightings) if (t - s.seenAt > SIGHTING_TTL_MS) this.sightings.delete(id);
        for (const [id, s] of this.scouts) if (t - s.at > SCOUT_TTL_MS) this.scouts.delete(id);
        for (const [id, s] of this.tombstones) if (t > s.until) this.tombstones.delete(id);
    }

    // `source` es la licencia que manda el reporte. Sin huevos sirve de latido.
    report(source, body) {
        const jobId = String(body?.jobId || '').toLowerCase();
        const placeId = String(body?.placeId || '');
        if (!JOB_ID_RE.test(jobId)) return { ok: false, error: 'Servidor inválido' };
        if (!this.placeIds.has(placeId)) return { ok: false, error: 'Ese juego no está en el radar' };
        if (!Array.isArray(body.eggs) || body.eggs.length > MAX_EGGS_PER_REPORT) return { ok: false, error: 'Lista de huevos inválida' };

        this.prune();
        const t = this.now();
        this.scouts.set(source, { at: t, jobId });
        let mine = 0;
        for (const s of this.sightings.values()) if (s.sources.has(source)) mine += 1;

        let accepted = 0;
        for (const raw of body.eggs) {
            const egg = cleanEgg(raw);
            if (!egg) continue;
            // El mismo huevo visto por dos personas es uno solo.
            const id = crypto.createHash('sha256')
                .update(`${jobId}|${egg.name.toLowerCase()}|${egg.value.toPrecision(3)}`).digest('base64url').slice(0, 16);
            const removed = this.tombstones.get(id);
            if (removed) {
                if (removed.sources.has(source)) continue;
                this.tombstones.delete(id); // alguien distinto lo ve: sí sigue ahí
            }
            const known = this.sightings.get(id);
            if (known) {
                if (!known.sources.has(source)) {
                    if (mine >= MAX_ACTIVE_PER_SOURCE) continue;
                    mine += 1;
                    known.sources.add(source);
                }
                known.seenAt = t;
                known.rarity = known.rarity || egg.rarity;
            } else {
                if (mine >= MAX_ACTIVE_PER_SOURCE) continue;
                mine += 1;
                this.sightings.set(id, { id, ...egg, jobId, placeId, firstAt: t, seenAt: t, sources: new Set([source]), gone: new Set() });
            }
            accepted += 1;
        }
        if (this.sightings.size > MAX_SIGHTINGS) {
            const extra = [...this.sightings.values()].sort((a, b) => a.value - b.value).slice(0, this.sightings.size - MAX_SIGHTINGS);
            for (const s of extra) this.sightings.delete(s.id);
        }
        return { ok: true, accepted };
    }

    // "Ya no está". Se retira con dos personas distintas, o con una si es quien
    // lo reportó o el admin: así nadie vacía el radar por su cuenta.
    markGone(id, voter, { isAdmin = false } = {}) {
        this.prune();
        const s = this.sightings.get(id);
        if (!s) return { ok: true, removed: true };
        s.gone.add(voter);
        const removed = isAdmin || s.sources.has(voter) || s.gone.size >= GONE_VOTES;
        if (removed) {
            this.sightings.delete(id);
            this.tombstones.set(id, { until: this.now() + TOMBSTONE_MS, sources: s.sources });
        }
        return { ok: true, removed };
    }

    // Lo que ve cada quien. Un huevo bloqueado (sin licencia y por encima del
    // tope gratis) sale SIN servidor ni enlace: no basta con ocultarlo en la página.
    feed({ full = false, limit = 150 } = {}) {
        this.prune();
        const eggs = [...this.sightings.values()].sort((a, b) => b.value - a.value).slice(0, limit).map((s) => {
            const locked = !full && s.value > this.freeMax;
            return {
                id: s.id, name: s.name, value: s.value, rarity: s.rarity, firstAt: s.firstAt, seenAt: s.seenAt,
                scouts: s.sources.size, locked, joinUrl: locked ? null : joinUrl(s.placeId, s.jobId),
            };
        });
        return {
            now: this.now(), full, freeMax: this.freeMax, eggs,
            scouts: this.scouts.size, servers: new Set([...this.scouts.values()].map((s) => s.jobId)).size,
        };
    }
}

module.exports = { Radar, RARITIES, parsePlaceIds, parseFreeMax, cleanEgg, joinUrl, SIGHTING_TTL_MS, SCOUT_TTL_MS, TOMBSTONE_MS, MAX_ACTIVE_PER_SOURCE };
