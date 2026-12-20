const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// !play with YouTube: anyone can ask for a song (trial included), the server keeps the clock of what plays, and
// the panel or the overlay only follows it. YouTube itself is stubbed here: these tests never reach the network.

const queueLib = require('./lib/musicQueue');
const { MAX_PENDING_PER_USER, END_GRACE_MS, MUSIC_QUEUE_INTERNAL_CAP } = queueLib;

// ── Pure queue helpers ─────────────────────────────

const song = (n, extra = {}) => ({ videoId: `vid${n}`, title: `Song ${n}`, artist: 'Artist', albumArt: '', durationSec: 180, ...extra });

test('a track keeps its progress across a pause and resumes where it was', () => {
  const request = queueLib.createMusicRequest({ id: 1, song: song(1), username: 'ana', now: 0 });
  let np = queueLib.startTrack(request, { now: 1000, streamToken: 't' });
  assert.equal(queueLib.elapsedMs(np, 31_000), 30_000);
  np = queueLib.pauseTrack(np, 31_000);
  assert.equal(queueLib.elapsedMs(np, 999_999), 30_000, 'paused: the clock stops');
  np = queueLib.resumeTrack(np, 100_000);
  assert.equal(queueLib.elapsedMs(np, 110_000), 40_000);
  assert.equal(queueLib.remainingMs(np, 110_000), 180_000 + END_GRACE_MS - 40_000);
});

test('each viewer can have a few songs waiting, and the queue has a ceiling', () => {
  const queue = Array.from({ length: MAX_PENDING_PER_USER }, (_, i) => queueLib.createMusicRequest({ id: i, song: song(i), username: 'ana' }));
  assert.equal(queueLib.requestLimitError({ queue, username: 'ana' }), 'user_limit');
  assert.equal(queueLib.requestLimitError({ queue, username: 'bob' }), null);
  const full = Array.from({ length: MUSIC_QUEUE_INTERNAL_CAP }, (_, i) => queueLib.createMusicRequest({ id: i, song: song(i), username: `u${i}` }));
  assert.equal(queueLib.requestLimitError({ queue: full, username: 'new' }), 'queue_full');
});

test('the same video is not queued twice, playing or waiting', () => {
  const queue = [queueLib.createMusicRequest({ id: 1, song: song(1), username: 'ana' })];
  const nowPlaying = { videoId: 'vid9' };
  assert.equal(queueLib.isAlreadyQueued({ queue, nowPlaying, videoId: 'vid1' }), true);
  assert.equal(queueLib.isAlreadyQueued({ queue, nowPlaying, videoId: 'vid9' }), true);
  assert.equal(queueLib.isAlreadyQueued({ queue, nowPlaying, videoId: 'vid2' }), false);
});

// ── YouTube result mapping ─────────────────────────

const { _internal: yt } = require('./youtubeMusic');

test('YouTube Music songs and plain videos map to the same shape, with the smallest thumbnail', () => {
  const fromMusic = yt.fromMusicItem({
    id: 'abc', title: 'Despacito', artists: [{ name: 'Luis Fonsi' }, { name: 'Daddy Yankee' }], duration: { seconds: 229 },
    thumbnails: [{ url: 'big', width: 544 }, { url: 'small', width: 60 }],
  });
  assert.deepEqual(fromMusic, { videoId: 'abc', title: 'Despacito', artist: 'Luis Fonsi, Daddy Yankee', durationSec: 229, albumArt: 'small' });
  const fromVideo = yt.fromVideo({ video_id: 'xyz', title: { text: 'Song' }, author: { name: 'Channel' }, duration: { seconds: 200 }, thumbnails: [{ url: 'a', width: 120 }] });
  assert.deepEqual(fromVideo, { videoId: 'xyz', title: 'Song', artist: 'Channel', durationSec: 200, albumArt: 'a' });
});

test('live streams and hour-long mixes are skipped', () => {
  assert.equal(yt.fromVideo({ video_id: 'live', title: 'x', duration: { seconds: 0 }, is_live: true }), null);
  assert.equal(yt.fromVideo({ video_id: 'mix', title: 'x', duration: { seconds: 3600 } }), null);
  assert.equal(yt.fromMusicItem({ id: 'nodur', title: 'x' }), null);
});

test('the player script runs in its own context and only returns what the decipher asked for', () => {
  // Misma forma que arma youtubei.js: variables del reproductor, la función
  // process y un `return process(...)` al final (cuerpo de función).
  const script = { output: 'var exportedVars = {}; function process(n, sp, s) { return { n: n + "!", sig: typeof require + "/" + typeof globalThis.process }; }\nreturn process("abc", "", "");' };
  const result = yt.evaluatePlayerScript(script, { n: 'abc' });
  assert.equal(result.n, 'abc!');
  assert.equal(result.sig, 'undefined/undefined', 'ni require ni el process de Node: process es solo la función del script');
  assert.throws(() => yt.evaluatePlayerScript({ output: 'function process(){ while(true){} }\nreturn process();' }, {}), /timed out/);
});

// ── Tenant: commands, queue and clock ──────────────

function loadMusicModule({ searchSong, resolveAudioUrl, relatedSong, playback = 'server' }) {
  const saved = [];
  const stubs = {
    db: { setMusicSettings: async (id, settings) => { saved.push(settings); } },
    auth: { signMusicStreamToken: (licenseId, videoId) => `pass-${licenseId}-${videoId}` },
    youtubeMusic: { searchSong, resolveAudioUrl, relatedSong: relatedSong || (async () => null) },
  };
  const context = {
    module: { exports: {} },
    require: (name) => {
      if (name.endsWith('/db')) return stubs.db;
      if (name.endsWith('/auth')) return stubs.auth;
      if (name.endsWith('/youtubeMusic')) return stubs.youtubeMusic;
      if (name.endsWith('/musicQueue')) return queueLib;
      throw new Error(`unexpected require ${name}`);
    },
    console: { log() {}, error() {}, warn() {} },
    setTimeout, clearTimeout, Date, Math, Number, Boolean, String, JSON, Error, encodeURIComponent,
    process: { env: { MUSIC_PLAYBACK: playback } },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./lib/tenant/music'), 'utf8'), context);
  return { proto: context.module.exports, saved };
}

function makeTenant(options = {}) {
  const resolved = [];
  const { proto, saved } = loadMusicModule({
    searchSong: options.searchSong || (async (query) => song(query.replace(/\D/g, '') || 0, { title: query })),
    resolveAudioUrl: options.resolveAudioUrl || (async (videoId) => { resolved.push(videoId); return { url: 'https://g/x' }; }),
    relatedSong: options.relatedSong,
    playback: options.playback,
  });
  const tenant = Object.create(proto);
  const events = [];
  tenant.licenseId = 'lic';
  tenant.logId = 'test';
  tenant.broadcast = { emit: (name, payload) => events.push({ name, payload }) };
  tenant.initMusicState();
  tenant.musicSettings.allUsers = true;
  return { tenant, events, saved, resolved, lastState: () => {
    // Objects built inside the vm context are from another realm: compare plain copies.
    const payload = events.filter((e) => e.name === 'music_queue_update').at(-1)?.payload;
    return payload && JSON.parse(JSON.stringify(payload));
  } };
}

const viewer = (uniqueId, extra = {}) => ({ uniqueId, ...extra });
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('the first !play starts playing right away; the next ones wait in line', async () => {
  const { tenant, lastState } = makeTenant();
  tenant.processPlayCommand('!play song 1', viewer('ana'), {});
  await flush();
  tenant.processPlayCommand('!play song 2', viewer('bob'), {});
  await flush();
  const state = lastState();
  assert.equal(state.nowPlaying.title, 'song 1');
  assert.equal(state.nowPlaying.requestedBy, 'ana');
  assert.equal(state.nowPlaying.streamPath, '/api/music/stream/pass-lic-vid1');
  assert.deepEqual(state.queue.map((s) => s.title), ['song 2']);
  tenant.stopMusic();
});

test('!skip moves to the next song, and with nothing left the player goes quiet', async () => {
  const { tenant, lastState } = makeTenant();
  tenant.processPlayCommand('!play song 1', viewer('ana'), {});
  await flush();
  tenant.processPlayCommand('!play song 2', viewer('bob'), {});
  await flush();
  tenant.processPlayCommand('!skip', viewer('carla'), {});
  await flush();
  assert.equal(lastState().nowPlaying.title, 'song 2');
  tenant.processPlayCommand('!skip', viewer('carla'), {});
  await flush();
  assert.equal(lastState().nowPlaying, null);
  assert.deepEqual(lastState().queue, []);
});

test('!revoke takes out only your own requests, and skips your song if it is the one playing', async () => {
  const { tenant, lastState } = makeTenant();
  for (const [user, n] of [['ana', 1], ['bob', 2], ['ana', 3], ['carla', 4]]) {
    tenant.processPlayCommand(`!play song ${n}`, viewer(user), {});
    await flush();
  }
  tenant.processPlayCommand('!revoke', viewer('ana'), {});
  await flush();
  assert.equal(lastState().nowPlaying.title, 'song 2', 'ana\'s song was playing: it is skipped');
  assert.deepEqual(lastState().queue.map((s) => s.requestedBy), ['carla']);
  tenant.stopMusic();
});

test('permissions, the off switch and the per-viewer limit are enforced on the server', async () => {
  const { tenant, lastState } = makeTenant();
  tenant.musicSettings = { ...tenant.musicSettings, allUsers: false, moderators: true, fanMembers: false };
  tenant.processPlayCommand('!play song 1', viewer('ana'), {});
  await flush();
  assert.equal(lastState(), undefined, 'a regular viewer cannot ask');
  tenant.processPlayCommand('!play song 1', viewer('mod', { isModerator: true }), {});
  await flush();
  assert.equal(lastState().nowPlaying.title, 'song 1');

  tenant.musicSettings.enabled = false;
  tenant.processPlayCommand('!play song 2', viewer('mod', { isModerator: true }), {});
  await flush();
  assert.deepEqual(lastState().queue, [], 'off means off, even for moderators');

  tenant.musicSettings = { ...tenant.musicSettings, enabled: true, allUsers: true };
  for (let n = 10; n < 10 + MAX_PENDING_PER_USER + 2; n++) {
    tenant.processPlayCommand(`!play song ${n}`, viewer('spammer'), {});
    await flush();
  }
  assert.equal(lastState().queue.filter((s) => s.requestedBy === 'spammer').length, MAX_PENDING_PER_USER);
  tenant.stopMusic();
});

test('a song YouTube will not play is skipped with a notice to the panel, never to the chat', async () => {
  const { tenant, events, lastState } = makeTenant({
    resolveAudioUrl: async (videoId) => { if (videoId === 'vid1') throw new Error('blocked'); return { url: 'ok' }; },
  });
  tenant.musicState.queue.push(
    queueLib.createMusicRequest({ id: 1, song: song(1), username: 'ana' }),
    queueLib.createMusicRequest({ id: 2, song: song(2), username: 'bob' }),
  );
  await tenant.playNextSong();
  assert.equal(lastState().nowPlaying.videoId, 'vid2');
  const notice = events.find((e) => e.name === 'music_error');
  assert.match(notice.payload.message, /Song 1.*no se pudo reproducir/);
  tenant.stopMusic();
});

test('a song that is not found tells the panel who asked for what', async () => {
  const { tenant, events } = makeTenant({ searchSong: async () => null });
  tenant.processPlayCommand('!play nada que ver', viewer('ana'), {});
  await flush();
  assert.match(events.find((e) => e.name === 'music_error').payload.message, /@ana pidió "nada que ver"/);
});

test('when the song ends the server moves on by itself', async () => {
  const { tenant, lastState } = makeTenant({ searchSong: async (q) => song(q.replace(/\D/g, ''), { durationSec: 0.01 }) });
  tenant.processPlayCommand('!play song 1', viewer('ana'), {});
  await flush();
  tenant.processPlayCommand('!play song 2', viewer('bob'), {});
  await flush();
  assert.equal(lastState().nowPlaying.videoId, 'vid1');
  await new Promise((resolve) => setTimeout(resolve, END_GRACE_MS + 200));
  assert.equal(lastState().nowPlaying.videoId, 'vid2');
  tenant.stopMusic();
});

test('a playback error only skips the song it was about, even if several players report it', async () => {
  const { tenant, lastState } = makeTenant();
  tenant.processPlayCommand('!play song 1', viewer('ana'), {});
  await flush();
  tenant.processPlayCommand('!play song 2', viewer('bob'), {});
  await flush();
  const handlers = {};
  tenant.registerMusicHandlers({ authMethod: 'licenseKey', on: (name, fn) => { handlers[name] = fn; } });
  const failedId = lastState().nowPlaying.id;
  handlers.music_playback_error(failedId);
  await flush();
  handlers.music_playback_error(failedId); // a second overlay, late
  await flush();
  assert.equal(lastState().nowPlaying.videoId, 'vid2');
  tenant.stopMusic();
});

test('only the panel can control playback; an OBS overlay key cannot skip, pause or change settings', async () => {
  const { tenant, lastState, saved } = makeTenant();
  tenant.processPlayCommand('!play song 1', viewer('ana'), {});
  await flush();
  const overlay = {};
  tenant.registerMusicHandlers({ authMethod: 'licenseKey', on: (name, fn) => { overlay[name] = fn; } });
  overlay.music_skip();
  overlay.music_pause();
  overlay.clear_music_queue();
  overlay.update_music_settings({ volume: 5 });
  await flush();
  assert.equal(lastState().nowPlaying.videoId, 'vid1');
  assert.equal(lastState().nowPlaying.paused, false);
  assert.equal(saved.length, 0);

  const panel = {};
  tenant.registerMusicHandlers({ authMethod: 'jwt', on: (name, fn) => { panel[name] = fn; } });
  panel.music_pause();
  assert.equal(lastState().nowPlaying.paused, true);
  panel.music_resume();
  assert.equal(lastState().nowPlaying.paused, false);
  panel.update_music_settings({ volume: 250, maxQueueSize: 0, minFanLevel: 99 });
  assert.equal(saved.at(-1).volume, 100, 'kept within range');
  assert.equal(saved.at(-1).minFanLevel, 50);
  assert.equal(lastState().volume, 100);
  tenant.stopMusic();
});

test('with the YouTube player nothing is downloaded: the song is announced at once, without a stream path', async () => {
  const { tenant, lastState, resolved } = makeTenant({ playback: 'embed' });
  tenant.processPlayCommand('!play song 1', viewer('ana'), {});
  await flush();
  const state = lastState();
  assert.equal(state.nowPlaying.videoId, 'vid1');
  assert.equal(state.nowPlaying.player, 'embed');
  assert.equal(state.nowPlaying.streamPath, undefined);
  assert.deepEqual(resolved, []);
  tenant.stopMusic();
});

test('the YouTube player reports the real start (after an ad) and the end; early or stale reports are ignored', async () => {
  const { tenant, lastState } = makeTenant({ playback: 'embed' });
  const handlers = {};
  tenant.registerMusicHandlers({ authMethod: 'overlay_key', on: (name, fn) => { handlers[name] = fn; } });
  tenant.processPlayCommand('!play song 1', viewer('ana'), {});
  tenant.processPlayCommand('!play song 2', viewer('ana'), {});
  await flush();
  const first = tenant.musicState.nowPlaying;
  handlers.music_track_ended(first.id); // just started: a broken player, not the end
  assert.equal(tenant.musicState.nowPlaying.id, first.id);
  handlers.music_track_playing(first.id, 30); // the ad is over and it is at 0:30
  assert.ok(Math.abs(Date.now() - tenant.musicState.nowPlaying.startedAt - 30000) < 1000);
  handlers.music_track_ended(999); // another song
  assert.equal(tenant.musicState.nowPlaying.id, first.id);
  handlers.music_track_ended(first.id);
  await flush();
  assert.equal(lastState().nowPlaying.title, 'song 2');
  tenant.stopMusic();
});

test('a video that cannot be embedded is swapped once for another version of the same song', async () => {
  const searches = [];
  const { tenant, lastState } = makeTenant({
    playback: 'embed',
    searchSong: async (query, options = {}) => {
      searches.push({ query, exclude: options.exclude || [] });
      return options.exclude ? song(9, { title: 'Song 1 (audio)' }) : song(1, { title: 'Song 1' });
    },
  });
  const handlers = {};
  tenant.registerMusicHandlers({ authMethod: 'overlay_key', on: (name, fn) => { handlers[name] = fn; } });
  tenant.processPlayCommand('!play song 1', viewer('ana'), {});
  await flush();
  handlers.music_playback_error(tenant.musicState.nowPlaying.id, 'embed_blocked');
  await flush();
  assert.equal(searches[1].query, 'Song 1 Artist');
  assert.deepEqual([...searches[1].exclude], ['vid1']);
  const state = lastState();
  assert.equal(state.nowPlaying.videoId, 'vid9');
  assert.equal(state.nowPlaying.requestedBy, 'ana');
  // The replacement is blocked too: now it is skipped.
  handlers.music_playback_error(tenant.musicState.nowPlaying.id, 'embed_blocked');
  await flush();
  assert.equal(lastState().nowPlaying, null);
  tenant.stopMusic();
});

test('autoplay: with the queue empty it keeps going with a related song, never one that just played', async () => {
  const asked = [];
  const { tenant, lastState } = makeTenant({
    playback: 'embed',
    relatedSong: async (videoId, exclude) => { asked.push({ videoId, exclude: [...exclude] }); return song(7, { title: 'Related' }); },
  });
  tenant.processPlayCommand('!play song 1', viewer('ana'), {});
  await flush();
  await tenant.playNextSong(); // autoplay off: silence
  assert.equal(lastState().nowPlaying, null);
  assert.equal(asked.length, 0);

  tenant.musicSettings.autoplay = true;
  tenant.resumeMusic(); // nothing playing, empty queue: autoplay starts
  await flush();
  const state = lastState();
  assert.equal(state.nowPlaying.title, 'Related');
  assert.equal(state.nowPlaying.auto, true);
  assert.equal(state.nowPlaying.requestedBy, '');
  assert.equal(asked[0].videoId, 'vid1');
  assert.deepEqual(asked[0].exclude, ['vid1']);
  tenant.stopMusic();
});

test('settings saved while the music was Spotify still load, with a default volume', () => {
  const { proto } = loadMusicModule({ searchSong: async () => null, resolveAudioUrl: async () => ({}) });
  const legacy = { enabled: false, allUsers: true, moderators: false, fanMembers: true, minFanLevel: 7, maxQueueSize: 5 };
  const result = proto.sanitizeMusicSettings(legacy, proto.defaultMusicSettings());
  assert.deepEqual({ ...result }, { ...legacy, volume: 50, source: 'youtube', autoplay: false });
});

test('normalizeProxy acepta URL, host:puerto y host:puerto:usuario:clave', () => {
    const { normalizeProxy } = require('./youtubeMusic')._internal;
    assert.equal(normalizeProxy('http://u:p@h.com:80'), 'http://u:p@h.com:80');
    assert.equal(normalizeProxy('h.com:8080'), 'http://h.com:8080');
    assert.equal(normalizeProxy(' h.com:6060:user-a-b:cl@ve '), 'http://user-a-b:cl%40ve@h.com:6060');
    assert.equal(normalizeProxy(''), null);
    assert.equal(normalizeProxy('basura'), null);
});

test('withNewSession cambia solo el id de sesión del usuario del proxy', () => {
    const { withNewSession } = require('./youtubeMusic')._internal;
    const base = 'http://abc-country-us-session-mxugurtqnl-lifetime-10:cl%40ve@rp.example.com:6060';
    const next = withNewSession(base);
    const m = next.match(/^http:\/\/abc-country-us-session-([a-z0-9]{10})-lifetime-10:cl%40ve@rp\.example\.com:6060\/?$/);
    assert.ok(m, next);
    assert.notEqual(m[1], 'mxugurtqnl');
    assert.equal(withNewSession('http://user:pass@h.com:80'), null);
    assert.equal(withNewSession('no es url'), null);
});

test('parseCookies acepta cabecera Cookie y cookies.txt', () => {
    const { parseCookies } = require('./youtubeMusic')._internal;
    assert.equal(parseCookies(''), '');
    assert.equal(parseCookies('SID=a; HSID=b'), 'SID=a; HSID=b');
    assert.equal(parseCookies('Cookie: SID=a'), 'SID=a');
    const txt = [
        '# Netscape HTTP Cookie File',
        '.youtube.com\tTRUE\t/\tTRUE\t0\tSID\taaa',
        '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tHSID\tbbb',
        '.otro.com\tTRUE\t/\tTRUE\t0\tX\tzzz',
    ].join('\n');
    assert.equal(parseCookies(txt), 'SID=aaa; HSID=bbb');
    assert.equal(parseCookies(txt.replace(/\n/g, '\\n')), 'SID=aaa; HSID=bbb');
});

test('parseRange traduce la cabecera Range del navegador', () => {
    const { parseRange } = require('./youtubeMusic')._internal;
    assert.equal(parseRange(undefined, 100), null);
    assert.deepEqual(parseRange('bytes=0-', 100), { start: 0, end: 99 });
    assert.deepEqual(parseRange('bytes=10-19', 100), { start: 10, end: 19 });
    assert.deepEqual(parseRange('bytes=90-500', 100), { start: 90, end: 99 });
    assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
    assert.equal(parseRange('bytes=100-', 100), 'invalid');
    assert.equal(parseRange('bytes=-', 100), 'invalid');
});

test('contentLengthOf usa el tamaño del formato o el clen de la URL', () => {
    const { contentLengthOf } = require('./youtubeMusic')._internal;
    assert.equal(contentLengthOf({ content_length: '1234' }, 'https://x/v?clen=9'), 1234);
    assert.equal(contentLengthOf({}, 'https://x/v?clen=999'), 999);
    assert.equal(contentLengthOf({}, 'https://x/v'), null);
});

test('openAudioStream pide a googlevideo con &range= y el User-Agent del cliente', async () => {
    const yt = require('./youtubeMusic');
    const calls = [];
    const realFetch = globalThis.fetch;
    const savedProxy = process.env.MUSIC_YOUTUBE_PROXY;
    delete process.env.MUSIC_YOUTUBE_PROXY;
    globalThis.fetch = async (url, init) => {
        calls.push({ url, ua: init.headers['user-agent'], range: init.headers.range || init.headers.Range });
        const [, a, b] = /range=(\d+)-(\d+)/.exec(url);
        return new Response(Buffer.alloc(Number(b) - Number(a) + 1, 7), { status: 200 });
    };
    try {
        yt._internal.rememberAudioUrl('vid1', { url: 'https://gv.example/videoplayback?id=1', client: 'IOS', userAgent: 'UA-IOS', cpn: 'cpn123', mimeType: 'audio/webm', contentLength: 1000 });
        const opened = await yt.openAudioStream('vid1', 'bytes=100-');
        assert.equal(opened.status, 206);
        assert.equal(opened.headers['content-range'], 'bytes 100-999/1000');
        assert.equal(opened.headers['content-length'], '900');
        let size = 0;
        for await (const chunk of opened.body) size += chunk.length;
        assert.equal(size, 900);
        assert.equal(calls.length, 1);
        assert.match(calls[0].url, /&cpn=cpn123&range=100-999$/);
        assert.equal(calls[0].ua, 'UA-IOS');
        assert.equal(calls[0].range, undefined);
        const whole = await yt.openAudioStream('vid1', undefined);
        assert.equal(whole.status, 200);
        assert.equal(whole.headers['content-range'], undefined);
        whole.abort();
        whole.body.destroy();
        const bad = await yt.openAudioStream('vid1', 'bytes=5000-');
        assert.equal(bad.status, 416);
    } finally {
        globalThis.fetch = realFetch;
        if (savedProxy !== undefined) process.env.MUSIC_YOUTUBE_PROXY = savedProxy;
    }
});

test('pickAudioFormat elige el audio más liviano que llegue a la tasa objetivo', () => {
    const { pickAudioFormat } = require('./youtubeMusic')._internal;
    const f = (itag, mime, bitrate, video = false) => ({ itag, mime_type: mime, bitrate, has_audio: true, has_video: video });
    const formats = [
        f(251, 'audio/webm; codecs="opus"', 135000),
        f(250, 'audio/webm; codecs="opus"', 70000),
        f(249, 'audio/webm; codecs="opus"', 50000),
        f(140, 'audio/mp4; codecs="mp4a.40.2"', 130000),
        f(18, 'video/mp4', 500000, true),
    ];
    assert.equal(pickAudioFormat(formats, 64000).itag, 250);
    assert.equal(pickAudioFormat(formats, 160000).itag, 251, 'si ninguno llega, el mejor');
    assert.equal(pickAudioFormat(formats.filter((x) => x.itag === 140), 64000).itag, 140, 'sin WebM usa MP4');
    assert.equal(pickAudioFormat([], 64000), null);
});

test('la prueba de la URL revisa el principio y el final del archivo', () => {
    const { probeRanges, STREAM_CLIENTS } = require('./youtubeMusic')._internal;
    assert.deepEqual(probeRanges(2000000), [[0, 1023], [1998976, 1999999]]);
    assert.deepEqual(probeRanges(500), [[0, 499]]);
    assert.ok(STREAM_CLIENTS.indexOf('ANDROID_VR') < STREAM_CLIENTS.indexOf('IOS'), 'IOS va después de los que no piden PO token');
});

test('se cambia de IP ante verificación, bloqueo por país o falla de red, no por otros errores', () => {
    const { isIpFailure, isNetworkError } = require('./youtubeMusic')._internal;
    assert.ok(isIpFailure(['TV: LOGIN_REQUIRED Sign in to confirm you’re not a bot']));
    assert.ok(isIpFailure(['TV: UNPLAYABLE It was blocked due to the claimed content by SME.']));
    assert.ok(isIpFailure(['sesión: fetch failed']));
    assert.ok(!isIpFailure(['WEB_EMBEDDED: This video is unavailable', 'WEB: No valid URL to decipher']));
    assert.ok(isNetworkError('Connect Timeout Error'));
    assert.ok(!isNetworkError('Video unavailable'));
});

test('yt-dlp: el selector pide el audio liviano que llegue a la tasa, sin DRC, con respaldo', () => {
    const { ytDlpFormatSelector } = require('./youtubeMusic')._internal;
    const selector = ytDlpFormatSelector(64);
    const options = selector.split('/');
    assert.equal(options[0], 'wa[ext=webm][abr>=64][vcodec=none][format_id!*=drc]');
    assert.equal(options[1], 'wa[ext=m4a][abr>=64][vcodec=none][format_id!*=drc]');
    assert.equal(options[options.length - 1], 'ba');
});

test('una canción que yt-dlp bajó a disco se sirve desde el archivo, con rangos', async () => {
    const fs = require('fs');
    const path = require('path');
    const yt = require('./youtubeMusic');
    const { rememberAudioUrl, AUDIO_DIR } = yt._internal;
    fs.mkdirSync(AUDIO_DIR, { recursive: true });
    const file = path.join(AUDIO_DIR, 'filetest-1.webm');
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
    fs.writeFileSync(file, bytes);
    rememberAudioUrl('filetest', { file, client: 'yt-dlp', mimeType: 'audio/webm', contentLength: 1000 });

    const read = async (opened) => { const parts = []; for await (const c of opened.body) parts.push(c); return Buffer.concat(parts); };
    const partial = await yt.openAudioStream('filetest', 'bytes=100-199');
    assert.equal(partial.status, 206);
    assert.equal(partial.headers['content-range'], 'bytes 100-199/1000');
    assert.equal(partial.headers['content-length'], '100');
    assert.deepEqual(await read(partial), bytes.subarray(100, 200));
    const whole = await yt.openAudioStream('filetest');
    assert.equal(whole.status, 200);
    assert.equal((await read(whole)).length, 1000);
    assert.equal((await yt.openAudioStream('filetest', 'bytes=2000-')).status, 416);
    fs.rmSync(file, { force: true });
});

test('sin MUSIC_YOUTUBE_PROXY se usan las proxies de YouTube del Downloader', () => {
    const { configuredProxies } = require('./youtubeMusic')._internal;
    const saved = { m: process.env.MUSIC_YOUTUBE_PROXY, y: process.env.YTDL_YOUTUBE_PROXY, t: process.env.YTDL_PROXY };
    try {
        delete process.env.MUSIC_YOUTUBE_PROXY;
        process.env.YTDL_YOUTUBE_PROXY = 'h.com:1:u:p';
        assert.deepEqual(configuredProxies(), ['http://u:p@h.com:1']);
        process.env.YTDL_YOUTUBE_PROXY = 'on';
        process.env.YTDL_PROXY = 'http://a:b@t.com:2';
        assert.deepEqual(configuredProxies(), ['http://a:b@t.com:2']);
        process.env.MUSIC_YOUTUBE_PROXY = 'm.com:3';
        assert.deepEqual(configuredProxies(), ['http://m.com:3']);
    } finally {
        for (const [k, v] of [['MUSIC_YOUTUBE_PROXY', saved.m], ['YTDL_YOUTUBE_PROXY', saved.y], ['YTDL_PROXY', saved.t]]) {
            if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
    }
});

test('API oficial: búsqueda de respaldo y consulta de qué videos se pueden insertar', async () => {
    const { searchWithDataApi, embeddableIds } = require('./youtubeMusic')._internal;
    const realFetch = globalThis.fetch;
    const saved = process.env.YOUTUBE_API_KEY;
    process.env.YOUTUBE_API_KEY = 'k-test';
    const calls = [];
    globalThis.fetch = async (url) => {
        const u = new URL(url);
        calls.push(u.pathname.split('/').pop());
        assert.equal(u.searchParams.get('key'), 'k-test');
        if (u.pathname.endsWith('/search')) {
            assert.equal(u.searchParams.get('videoEmbeddable'), 'true');
            return Response.json({ items: [{ id: { videoId: 'a' } }, { id: { videoId: 'b' } }, { id: { videoId: 'c' } }] });
        }
        return Response.json({ items: [
            { id: 'a', status: { embeddable: false }, contentDetails: { duration: 'PT3M' }, snippet: { title: 'A' } },
            { id: 'b', status: { embeddable: true }, contentDetails: { duration: 'PT3M30S' }, snippet: { title: 'B', channelTitle: 'Artista - Topic', liveBroadcastContent: 'none', thumbnails: { default: { url: 'https://i/b.jpg' } } } },
            { id: 'c', status: { embeddable: true }, contentDetails: { duration: 'PT30M' }, snippet: { title: 'C' } },
        ] });
    };
    try {
        const found = await searchWithDataApi('algo', new Set(['zzz']));
        assert.deepEqual(found, { videoId: 'b', title: 'B', artist: 'Artista', durationSec: 210, albumArt: 'https://i/b.jpg' });
        assert.deepEqual(calls, ['search', 'videos']);
        assert.deepEqual([...await embeddableIds(['a', 'b', 'c'])].sort(), ['b', 'c']);
    } finally {
        globalThis.fetch = realFetch;
        if (saved === undefined) delete process.env.YOUTUBE_API_KEY; else process.env.YOUTUBE_API_KEY = saved;
    }
});
