const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const express = require('express');
const { Radar, parsePlaceIds, parseFreeMax, SIGHTING_TTL_MS, MAX_ACTIVE_PER_SOURCE } = require('./lib/radar');

const PLACE = '107778070777162';
const JOB = '0f4c1a52-7d0e-4b56-9a51-3f1de2a7c001';
const JOB2 = '0f4c1a52-7d0e-4b56-9a51-3f1de2a7c002';
const big = { name: 'Void Dragon Egg', value: 35e9, rarity: 'eternal' };
const small = { name: 'Koi Egg', value: 12e6, rarity: 'cosmic' };
const report = (eggs, over) => ({ jobId: JOB, placeId: PLACE, eggs, ...over });

function make() {
  const clock = { t: 1_000_000 };
  return { clock, radar: new Radar({ now: () => clock.t }) };
}

test('un huevo caro sale bloqueado y SIN su servidor para quien no tiene licencia', () => {
  const { radar } = make();
  assert.deepEqual(radar.report('ana', report([big, small])), { ok: true, accepted: 2 });
  const free = radar.feed();
  assert.deepEqual(free.eggs.map((e) => [e.name, e.locked]), [['Void Dragon Egg', true], ['Koi Egg', false]]);
  assert.equal(free.eggs[0].joinUrl, null);
  assert.ok(!JSON.stringify(free.eggs[0]).includes(JOB));
  assert.equal(radar.feed({ full: true }).eggs[0].joinUrl, `roblox://experiences/start?placeId=${PLACE}&gameInstanceId=${JOB}`);
  assert.ok(!JSON.stringify(radar.feed({ full: true })).includes('ana'), 'no se publica quién lo vio');
});

test('el mismo huevo visto por dos es uno; en otro servidor es otro', () => {
  const { radar } = make();
  radar.report('ana', report([big]));
  radar.report('beto', report([{ ...big, name: 'void dragon egg' }]));
  radar.report('beto', report([big], { jobId: JOB2 }));
  const feed = radar.feed({ full: true });
  assert.deepEqual(feed.eggs.map((e) => e.scouts).sort(), [1, 2]);
  assert.equal(feed.scouts, 2);
});

test('caduca si nadie lo vuelve a ver', () => {
  const { radar, clock } = make();
  radar.report('ana', report([big]));
  clock.t += SIGHTING_TTL_MS - 1;
  assert.equal(radar.feed().eggs.length, 1);
  clock.t += 2;
  const feed = radar.feed();
  assert.deepEqual([feed.eggs.length, feed.scouts, feed.servers], [0, 0, 0]);
});

test('rechaza otros juegos, servidores inventados y datos raros', () => {
  const { radar } = make();
  assert.equal(radar.report('ana', report([big], { placeId: '1' })).ok, false);
  assert.equal(radar.report('ana', report([big], { jobId: 'x&placeId=1' })).ok, false);
  assert.equal(radar.report('ana', report('x')).ok, false);
  assert.equal(radar.report('ana', undefined).ok, false);
  assert.equal(radar.report('ana', report([null, { name: '<>', value: 5 }, { name: 'Egg', value: '5' }, { name: 'Egg', value: Infinity }])).accepted, 0);
  radar.report('ana', report([{ name: '<b>Egg</b>', value: 5, rarity: 'inventada' }]));
  assert.deepEqual(radar.feed().eggs.map((e) => [e.name, e.rarity]), [['b Egg b', null]]);
});

test('"ya no está": dos personas, o quien lo reportó, o el admin', () => {
  const { radar } = make();
  radar.report('ana', report([big]));
  const id = radar.feed().eggs[0].id;
  assert.equal(radar.markGone(id, 'beto').removed, false);
  assert.equal(radar.markGone(id, 'beto').removed, false, 'la misma persona no cuenta dos veces');
  assert.equal(radar.markGone(id, 'caro').removed, true);
  radar.report('ana', report([big]));
  assert.equal(radar.feed().eggs.length, 0, 'no vuelve por quien ya lo había reportado');
  radar.report('dani', report([big]));
  assert.equal(radar.feed().eggs.length, 1, 'otra persona lo ve: sí sigue ahí');
  assert.equal(radar.markGone(id, 'dani').removed, true);
  radar.report('eva', report([big]));
  assert.equal(radar.markGone(id, 'admin', { isAdmin: true }).removed, true);
});

test('una sola licencia no puede llenar el radar', () => {
  const { radar } = make();
  for (let r = 0; r < 4; r++) radar.report('ana', report(Array.from({ length: 40 }, (_, i) => ({ name: `Egg ${r}-${i}`, value: 10 }))));
  assert.equal(radar.feed({ limit: 999 }).eggs.length, MAX_ACTIVE_PER_SOURCE);
});

test('ajustes del entorno', () => {
  assert.deepEqual(parsePlaceIds('12, 34,x'), ['12', '34']);
  assert.deepEqual(parsePlaceIds(''), [PLACE]);
  assert.equal(parseFreeMax(''), 10e9);
  assert.equal(parseFreeMax('0'), 0);
  assert.equal(parseFreeMax('abc'), 10e9);
});

// Rutas reales sobre Express, con el auth.js real y una base de mentira.
async function withServer(run) {
  process.env.JWT_SECRET = 'prueba';
  process.env.KEY_HASH_SECRET = 'prueba';
  const rows = { ana: { id: 'ana', key_hash: 'h1', username: 'ana', license_type: 'month', revoked: false, expires_at: null, session_id: 's1', multi_device: false } };
  const dbPath = require.resolve('./db');
  const saved = require.cache[dbPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { findCoreById: async (id) => rows[id] } };
  delete require.cache[require.resolve('./auth')];
  const auth = require('./auth');
  if (saved) require.cache[dbPath] = saved; else delete require.cache[dbPath];
  const { registerRadarRoutes } = require('./routes/radar');
  const app = express();
  app.use(express.json());
  const radar = new Radar();
  registerRadarRoutes(app, { auth, radar, publicUrl: 'https://ejemplo.test' });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const call = (method, url, token, body) => fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body),
  });
  try { await run({ auth, rows, call, session: auth.signSession(rows.ana, 's1') }); } finally {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  }
}

test('rutas: el token del explorador reporta pero no abre el radar completo ni la cuenta', () => withServer(async ({ auth, rows, call, session }) => {
  const scout = auth.radarTokenFor(rows.ana);
  assert.equal((await call('POST', '/api/radar/report', null, report([big]))).status, 401);
  assert.equal((await call('POST', '/api/radar/report', session, report([big]))).status, 401);
  assert.equal((await call('POST', '/api/radar/report', `${scout.slice(0, -1)}!`, report([big]))).status, 401);
  assert.equal((await call('POST', '/api/radar/report', scout, report([big]))).status, 200);
  assert.equal((await call('POST', '/api/radar/report', scout, report([big], { placeId: '9' }))).status, 400);
  const feed = async (token) => (await call('GET', '/api/radar/feed', token)).json();
  assert.equal((await feed()).eggs[0].locked, true);
  assert.equal((await feed(scout)).full, false);
  assert.equal((await feed('basura')).full, false);
  assert.equal((await feed(session)).eggs[0].locked, false);
  const id = (await feed()).eggs[0].id;
  assert.equal((await call('POST', `/api/radar/gone/${id}`)).status, 401);
  assert.equal((await (await call('POST', `/api/radar/gone/${id}`, session)).json()).removed, true);
}));

test('regenerar la clave invalida el token del explorador', () => withServer(async ({ auth, rows }) => {
  const scout = auth.radarTokenFor(rows.ana);
  assert.equal((await auth.resolveFromRadarToken(scout)).id, 'ana');
  rows.ana.key_hash = 'h2';
  assert.equal(await auth.resolveFromRadarToken(scout), null);
}));

const python = ['python3', 'python'].find((cmd) => spawnSync(cmd, ['--version']).status === 0);

test('la descarga es un ZIP válido con el explorador ya configurado', { skip: !python && 'sin Python' }, () => withServer(async ({ auth, rows, call, session }) => {
  assert.equal((await call('GET', '/api/radar/scout.zip')).status, 401);
  const res = await call('GET', '/api/radar/scout.zip', session);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-'));
  try {
    const zip = path.join(dir, 'x.zip');
    fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    const check = spawnSync(python, ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; z.extractall(sys.argv[2])', zip, dir], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'explorador-radar/config.json'), 'utf8'));
    assert.deepEqual(config, { servidor: 'https://ejemplo.test', token: auth.radarTokenFor(rows.ana), juegos: [PLACE] });
    assert.ok(fs.existsSync(path.join(dir, 'explorador-radar/iniciar.bat')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}));

test('explorador: lectura del registro y de los carteles', { skip: !python && 'sin Python' }, () => {
  const run = spawnSync(python, ['-B', 'test_explorador.py'], { cwd: path.join(__dirname, 'radar-scout'), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});
