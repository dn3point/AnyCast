'use strict';
// "The TV accepted it" is not "the TV plays it": the gateway watches, explains
// and moves on to the next delivery.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startOrigin, tsSegment } = require('./fixtures/origin');
const { startFakeTv } = require('../tools/fake-dlna-tv');
const { startGateway, serve, until } = require('./helpers');
const { ffmpegAvailable } = require('../src/transcode');

const FAST = { intervalMs: 30, graceMs: 120, timeoutMs: 3000 };
let origin;
let g;
const cleanups = [];
test.before(async () => {
  origin = await startOrigin();
  g = await startGateway({ watch: FAST });
});
test.after(async () => {
  for (const c of cleanups) await c();
  await g.gw.close();
  await origin.close();
});

async function newTv(opts) {
  const tv = await startFakeTv(opts);
  cleanups.push(() => tv.close());
  const r = await g.api('POST', '/api/devices', { location: tv.location });
  return { tv, id: r.body.device.id };
}
async function castTo(id, media, mode) {
  const r = await g.api('POST', '/api/cast', { deviceId: id, media, mode });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.session;
}
const settled = (id) => until(async () => {
  const s = (await g.api('GET', `/api/sessions/${id}`)).body;
  return s.phase !== 'starting' && s;
});

const PLAYLIST = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\ns0.ts\n#EXTINF:4,\ns1.ts\n#EXT-X-ENDLIST\n';
/** Lets our probe through but not a TV: what bot filters and old-TLS sites look like. */
const picky = () => serve((req, res) => {
  if (/FakeTV/.test(req.headers['user-agent'] || '')) {
    res.writeHead(403);
    return res.end();
  }
  const seg = req.url.endsWith('.ts');
  res.writeHead(200, { 'content-type': seg ? 'video/mp2t' : 'application/vnd.apple.mpegurl' });
  return res.end(seg ? tsSegment(1) : PLAYLIST);
});

test('a cast that works ends up as "playing"', async () => {
  const { id } = await newTv();
  const s = await castTo(id, { url: `${origin.base}/open/index.m3u8` });
  assert.equal(s.phase, 'starting');
  const end = await settled(s.id);
  assert.equal(end.phase, 'playing');
  assert.equal(end.mode, 'direct');
  assert.deepEqual(end.attempts, []);
});

test('direct playback fails on the TV -> switches to the relay by itself, and remembers', async () => {
  const site = await picky();
  cleanups.push(site.close);
  const { tv, id } = await newTv();
  const s = await castTo(id, { url: `${site.base}/v.m3u8`, headers: { 'user-agent': 'Phone' } });
  assert.equal(s.mode, 'direct', 'the probe had no reason to doubt it');
  const end = await settled(s.id);
  assert.equal(end.phase, 'playing');
  assert.equal(end.mode, 'proxy');
  assert.equal(end.attempts.length, 1);
  assert.equal(end.attempts[0].mode, 'direct');
  assert.deepEqual(tv.state.history.map((h) => h.ok), [false, true]);
  const again = await castTo(id, { url: `${site.base}/v2.m3u8`, headers: { 'user-agent': 'Phone' } });
  assert.equal(again.mode, 'proxy', 'no second round of trial and error');
});

test('a mode picked by hand is not overridden, but the failure is reported', async () => {
  const { id } = await newTv();
  const s = await castTo(id, { url: `${origin.base}/hls/master.m3u8`, headers: origin.browserHeaders() }, 'direct');
  const end = await settled(s.id);
  assert.equal(end.phase, 'failed');
  assert.equal(end.mode, 'direct');
  assert.match(end.problem, /电视自己访问视频网站失败/);
});

test('TV cannot reach the gateway: says so', async () => {
  const { id } = await newTv({ isolated: true });
  const s = await castTo(id, { url: `${origin.base}/hls/master.m3u8`, headers: origin.browserHeaders() }, 'proxy');
  const end = await settled(s.id);
  assert.equal(end.phase, 'failed');
  assert.match(end.problem, /没有来网关取视频/);
});

test('link expired between probe and playback: says so and does not try other modes', async () => {
  let n = 0;
  const site = await serve((req, res) => {
    // A playlist that works once (for the probe), like a one-time token.
    if (req.url.endsWith('.m3u8') && ++n > 1) {
      res.writeHead(410);
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    return res.end(PLAYLIST);
  });
  cleanups.push(site.close);
  const { tv, id } = await newTv();
  const s = await castTo(id, { url: `${site.base}/v.m3u8` });
  const end = await settled(s.id);
  assert.equal(end.phase, 'failed');
  assert.match(end.problem, /HTTP 410.*过期/);
  assert.equal(tv.state.history.length, 1);
});

test('TV without HLS support is served a remuxed stream after the relay fails', { skip: !ffmpegAvailable() }, async (t) => {
  const media = require('./fixtures/media');
  const dir = media.dir();
  t.after(() => dir.remove());
  dir.make('hls', 'index.m3u8');
  const site = await startOrigin({ realDir: dir.path });
  cleanups.push(site.close);
  const { tv, id } = await newTv({ plays: ['ts', 'mp4'] });
  const s = await castTo(id, { url: `${site.base}/real/index.m3u8`, headers: site.browserHeaders() });
  assert.equal(s.mode, 'proxy');
  const end = await settled(s.id);
  assert.equal(end.phase, 'playing', JSON.stringify(end));
  assert.equal(end.mode, 'transcode');
  assert.equal(end.reencode, false, 'H.264 is copied');
  assert.match(end.attempts[0].reason, /取到了数据但没有播放/);
  assert.ok(Math.abs(end.status.duration - 3) < 0.5, `duration known although the TV sees an endless stream: ${end.status.duration}`);
  assert.deepEqual(tv.state.history.map((h) => h.kind || h.error), ['this TV cannot decode hls', 'ts']);
});

test('using the remote control counts as playing; a new cast replaces the old one', async () => {
  const { id } = await newTv();
  const a = await castTo(id, { url: `${origin.base}/open/index.m3u8` });
  await g.api('POST', `/api/sessions/${a.id}/control`, { action: 'pause' });
  assert.equal((await settled(a.id)).phase, 'playing');
  const b = await castTo(id, { url: `${origin.base}/open/disguised.m3u8` });
  assert.equal((await g.api('GET', `/api/sessions/${a.id}`)).body.code, 'NO_SESSION');
  assert.equal((await settled(b.id)).phase, 'playing');
});

test('a cast that fails early leaves the running one alone', async () => {
  const { id } = await newTv();
  const a = await castTo(id, { url: `${origin.base}/hls/master.m3u8`, headers: origin.browserHeaders() });
  await settled(a.id);
  const r = await g.api('POST', '/api/cast', { deviceId: id, media: { url: `${origin.base}/gone.m3u8` } });
  assert.equal(r.body.code, 'UNREACHABLE');
  const still = await g.api('GET', `/api/sessions/${a.id}`);
  assert.equal(still.body.phase, 'playing');
  assert.equal((await fetch(still.body.playUrl)).status, 200, 'its relay URL still works');
});

test('a login page at the video address is not cast', async () => {
  const site = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>please log in</html>');
  });
  cleanups.push(site.close);
  const { id } = await newTv();
  const r = await g.api('POST', '/api/cast', { deviceId: id, media: { url: `${site.base}/video.mp4`, kind: 'progressive' } });
  assert.equal(r.body.code, 'NOT_MEDIA');
});

test('DRM and live-ness are read from the variant, not only from the master playlist', async () => {
  const site = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    const master = (v) => `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n${v}\n`;
    if (req.url === '/drm.m3u8') return res.end(master('drm-v.m3u8'));
    if (req.url === '/drm-v.m3u8') return res.end('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:4,\ns.ts\n#EXT-X-ENDLIST\n');
    if (req.url === '/live.m3u8') return res.end(master('live-v.m3u8'));
    return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\ns.ts\n');
  });
  cleanups.push(site.close);
  const { id } = await newTv();
  const drm = await g.api('POST', '/api/cast', { deviceId: id, media: { url: `${site.base}/drm.m3u8` } });
  assert.equal(drm.body.code, 'DRM');
  const listed = await g.api('POST', '/api/extract', { url: `${site.base}/p`, verifyOnly: true, candidates: [`${site.base}/live.m3u8`, `${site.base}/drm.m3u8`] });
  assert.deepEqual(listed.body.candidates.map((c) => [c.live, c.drm]), [[true, null], [false, 'FairPlay']]);
});
