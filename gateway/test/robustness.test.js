'use strict';
// Failures found in the design review, each reproduced before it was fixed.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startFakeTv } = require('../tools/fake-dlna-tv');
const { startFakeChromecast } = require('./fixtures/fake-chromecast');
const { startOrigin } = require('./fixtures/origin');
const { startGateway, serve, until } = require('./helpers');
const { createGateway } = require('../src/server');
const { request, lowerKeys } = require('../src/util/http-client');
const { CookieJar } = require('../src/util/cookies');
const { isPrivateHostUrl } = require('../src/util/net-guard');
const { findAll } = require('../src/util/xml');
const { extractFromHtml } = require('../src/extract/html');
const { rewriteMpd } = require('../src/proxy/dash');
const { InterfaceSockets } = require('../src/discovery/interfaces');
const { castDevicesFromPacket, TYPE, GOOGLECAST } = require('../src/discovery/mdns');
const { probeDirect, authority } = require('../src/cast');
const { ffmpegAvailable } = require('../src/transcode');

const M3U8 = 'application/vnd.apple.mpegurl';
const PLAYLIST = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\ns0.ts\n#EXT-X-ENDLIST\n';
const TS = Buffer.alloc(188 * 40);
for (let i = 0; i < TS.length; i += 188) TS[i] = 0x47;

let g;
const cleanups = [];
test.before(async () => {
  g = await startGateway({ watch: false });
});
test.after(async () => {
  for (const c of cleanups) await c();
  await g.gw.close();
});
async function site(handler) {
  const s = await serve(handler);
  cleanups.push(s.close);
  return s;
}
const relayUrl = (media) => g.gw.relay.mainUrl(g.base, g.gw.relay.createSource(media));
const uris = (text) => text.split('\n').filter((l) => l.startsWith('http'));
const answer = (res, type, body, headers = {}) => {
  res.writeHead(200, { 'content-type': type, ...headers });
  res.end(body);
};

// ---- talking to web servers -------------------------------------------------

test('a malformed redirect is an error, not the end of the process', async () => {
  const s = await site((req, res) => {
    res.writeHead(302, { location: 'http://%zz@127.0.0.1:1/x.mp4' });
    res.end();
  });
  // Without credentials in the target it is simply an unreachable address.
  await assert.rejects(request(`${s.base}/a`));
  const bad = await site((req, res) => {
    res.writeHead(302, { location: 'http://[oops/' });
    res.end();
  });
  await assert.rejects(request(`${bad.base}/a`), /Bad redirect/);
});

test('redirects: raw UTF-8 targets work, the cookie follows within the site only', async () => {
  const s = await site((req, res) => {
    if (req.url === '/a') {
      res.writeHead(302, { location: Buffer.from('/视频/b').toString('latin1') });
      return res.end();
    }
    if (req.url === '/out') {
      res.writeHead(302, { location: `http://localhost:${s.port}/c` });
      return res.end();
    }
    return answer(res, 'text/plain', JSON.stringify([decodeURI(req.url), req.headers.cookie || null]));
  });
  const get = async (p) => {
    const r = await request(s.base + p, { headers: { cookie: 'sid=1' } });
    let text = '';
    for await (const d of r.stream) text += d;
    return JSON.parse(text);
  };
  assert.deepEqual(await get('/a'), ['/视频/b', 'sid=1']);
  assert.deepEqual(await get('/out'), ['/c', null], '127.0.0.1 and localhost are different sites');
});

test('signed queries survive the low-latency HLS parameters', async () => {
  const s = await site((req, res) => answer(res, M3U8, PLAYLIST));
  await (await fetch(`${relayUrl({ url: `${s.base}/a.m3u8?sig=a~b(c)*d%20e`, kind: 'hls' })}?_HLS_msn=7&_HLS_part=1&x=2`)).text();
  assert.equal(s.hits[0].url, '/a.m3u8?sig=a~b(c)*d%20e&_HLS_msn=7&_HLS_part=1');
});

test('services that only listen on the gateway machine itself stay private', async () => {
  const s = await site((req, res) => answer(res, M3U8, PLAYLIST));
  process.env.ANYCAST_ALLOW_LOOPBACK = '0';
  try {
    const r = await g.api('POST', '/api/extract', { url: `${s.base}/a.m3u8` });
    assert.deepEqual(r.body.candidates, []);
    assert.equal((await fetch(relayUrl({ url: `http://localhost:${s.port}/a.m3u8` }))).status, 403);
    assert.equal(s.hits.length, 0);
  } finally {
    process.env.ANYCAST_ALLOW_LOOPBACK = '1';
  }
});

test('thorough extraction goes on after the first find and merges the results', async () => {
  const clip = Buffer.concat([Buffer.from('\0\0\0\x18ftypisom', 'latin1'), Buffer.alloc(4000)]);
  const s = await site((req, res) => {
    if (req.url === '/') return answer(res, 'text/html', '<video src="/film.mp4"></video>');
    return answer(res, 'video/mp4', clip);
  });
  const ask = async (thorough) => (await g.api('POST', '/api/extract', {
    url: `${s.base}/`, candidates: [`${s.base}/ad/preroll.mp4`], deep: false, thorough,
  })).body.candidates.map((c) => new URL(c.url).pathname);
  assert.deepEqual(await ask(false), ['/ad/preroll.mp4']);
  assert.deepEqual(await ask(true), ['/film.mp4', '/ad/preroll.mp4']);
});

test('headers a browser may capture but Node refuses to send are cleaned up', () => {
  const h = lowerKeys({ ':authority': 'x', Cookie: 'sid=1; nick=张三', 'X-A': 'b\r\nEvil: 1' });
  assert.deepEqual(Object.keys(h), ['cookie', 'x-a']);
  assert.equal(Buffer.from(h.cookie, 'latin1').toString('utf8'), 'sid=1; nick=张三');
  assert.equal(h['x-a'], 'bEvil: 1');
});

test('cookie jar: scope, expiry, override', () => {
  const jar = new CookieJar();
  jar.store('https://www.site.com/v/a.m3u8', ['t=new; Path=/v', 'all=1; Domain=.site.com; Path=/', 'gone=; Max-Age=0', 'x=1; Domain=com', 'y=1; Domain=other.com', 's=1; Secure; Path=/']);
  assert.equal(jar.header('https://www.site.com/v/1.ts', 't=old; gone=1; keep=1'), 't=new; keep=1; all=1; s=1');
  assert.equal(jar.header('https://cdn.site.com/v/1.ts'), 'all=1');
  assert.equal(jar.header('http://www.site.com/x'), 'all=1', 'not on another path, not without TLS');
  assert.equal(jar.header('https://evil.com/'), '');
});

test('a token handed out with the playlist (Set-Cookie) is sent with the segments', async () => {
  const s = await site((req, res) => {
    if (req.url === '/a.m3u8') return answer(res, M3U8, PLAYLIST, { 'set-cookie': 'hdntl=tok; Path=/' });
    if (!/hdntl=tok/.test(req.headers.cookie || '')) {
      res.writeHead(403);
      return res.end();
    }
    return answer(res, 'video/mp2t', TS);
  });
  const list = await (await fetch(relayUrl({ url: `${s.base}/a.m3u8`, kind: 'hls', headers: { cookie: 'sid=1' } }))).text();
  assert.equal((await fetch(uris(list)[0])).status, 200);
  assert.equal(s.hits[1].headers.cookie, 'sid=1; hdntl=tok');
});

test('a connection that breaks before the first bytes is retried, not passed on as an empty 200', async () => {
  let n = 0;
  const s = await site((req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': TS.length });
    if (++n === 1) res.write(TS.subarray(0, 100), () => setTimeout(() => res.destroy(), 10));
    else res.end(TS);
  });
  const src = g.gw.relay.createSource({ url: `${s.base}/a.m3u8`, kind: 'hls' });
  const url = g.gw.relay.entryUrl(g.base, src, g.gw.relay.addEntry(src, `${s.base}/1.ts`, 'segment'));
  const body = Buffer.from(await (await fetch(url)).arrayBuffer());
  assert.ok(body.equals(TS));
  assert.equal(n, 2);
});

test('when the TV hangs up before the origin answers, the origin connection is closed too', async () => {
  let closed = 0;
  const s = await site((req, res) => {
    res.on('close', () => closed++); // never answers
  });
  const ac = new AbortController();
  const p = fetch(relayUrl({ url: `${s.base}/slow.mp4` }), { signal: ac.signal }).catch(() => {});
  await until(() => s.hits.length === 1);
  ac.abort();
  await p;
  await until(() => closed === 1, 2000);
});

test('files without extension or proper type are described by what is inside', async () => {
  const flv = Buffer.concat([Buffer.from('FLV\x01\x05\0\0\0\x09', 'latin1'), Buffer.alloc(2000)]);
  const s = await site((req, res) => answer(res, 'application/octet-stream', flv));
  const r = await g.api('POST', '/api/extract', { url: `${s.base}/page`, verifyOnly: true, candidates: [`${s.base}/file`] });
  assert.equal(r.body.candidates[0].mime, 'video/x-flv');
  const res = await fetch(relayUrl({ url: `${s.base}/file`, mime: 'video/x-flv' }));
  assert.equal(res.headers.get('content-type'), 'video/x-flv');
});

test('DASH: placeholders in the directory part stay for the player to fill in', () => {
  const dirs = [];
  const map = (d) => `http://gw/d${dirs.push(d) - 1}/`;
  const mpd = (attr, base = '') => `<MPD>${base}<Period><SegmentTemplate media="${attr}"/></Period></MPD>`;
  const media = (xml) => /media="([^"]+)"/.exec(xml)[1];
  const abs = media(rewriteMpd(mpd('https://cdn/v/$RepresentationID$/chunk-$Number$.m4s'), 'https://site/m/x.mpd', map));
  assert.match(abs, /^http:\/\/gw\/d\d+\/\$RepresentationID\$\/chunk-\$Number\$\.m4s$/);
  assert.equal(dirs[0], 'https://cdn/v/');
  dirs.length = 0;
  rewriteMpd(mpd('/v/$RepresentationID$/$Number$.m4s', '<BaseURL>https://cdn/base/</BaseURL>'), 'https://site/m/x.mpd', map);
  assert.deepEqual(dirs, ['https://cdn/base/', 'https://cdn/v/'], 'root-relative to the BaseURL host');
});

test('hostile or huge pages do not freeze the gateway', () => {
  const timed = (fn) => {
    const t = process.hrtime.bigint();
    fn();
    return Number(process.hrtime.bigint() - t) / 1e6;
  };
  const size = 3 * 1024 * 1024;
  for (const unit of ['/', '<video ', '<meta ', '<iframe ', '<title ', '//a.mp4', 'QUJD']) {
    const ms = timed(() => extractFromHtml(unit.repeat(size / unit.length), 'http://x/'));
    assert.ok(ms < 1500, `${JSON.stringify(unit)}: ${Math.round(ms)} ms`);
  }
  assert.ok(timed(() => findAll('<service>'.repeat(60000), 'service')) < 500);
  assert.ok(timed(() => rewriteMpd(`<MPD>${'<BaseURL>'.repeat(200000)}`, 'http://x/a.mpd', () => 'http://g/')) < 1500);
});

test('media addresses are found inside scripts, player links and next to punctuation', () => {
  const urls = (html) => extractFromHtml(html, 'https://site/p').candidates.map((c) => c.url);
  assert.deepEqual(urls('var a={src:"https:\\/\\/cdn\\/a.m3u8?t=1&amp;u=2"}'), ['https://cdn/a.m3u8?t=1&u=2']);
  assert.ok(urls('<iframe src="/player.html?url=https://cdn/b.m3u8"></iframe>').includes('https://cdn/b.m3u8'));
  assert.deepEqual(urls('go(//cdn/c.mp4)'), ['https://cdn/c.mp4']);
});

// ---- who gets the login -----------------------------------------------------

test('extraction: the login cookie does not reach other sites on the page', async () => {
  const other = await site((req, res) => {
    if (req.url === '/frame') return answer(res, 'text/html', `<video src="/inner.mp4"></video>`);
    return answer(res, 'video/mp4', Buffer.concat([Buffer.from('\0\0\0\x18ftypisom', 'latin1'), Buffer.alloc(4000)]));
  });
  const elsewhere = `http://localhost:${other.port}`;
  const page = await site((req, res) => {
    if (req.url === '/own.mp4') return answer(res, 'video/mp4', Buffer.concat([Buffer.from('\0\0\0\x18ftypisom', 'latin1'), Buffer.alloc(4000)]));
    return answer(res, 'text/html', req.url === '/framed'
      ? `<iframe src="${elsewhere}/frame"></iframe>`
      : `<video src="/own.mp4"></video><video src="${elsewhere}/ad.mp4"></video>`);
  });
  for (const path of ['/thread?id=7', '/framed']) {
    const r = await g.api('POST', '/api/extract', { url: page.base + path, cookie: 'login=SECRET', deep: false });
    assert.ok(r.body.candidates.length > 0, path);
  }
  assert.ok(other.hits.length >= 3);
  for (const h of other.hits) {
    assert.equal(h.headers.cookie, undefined, h.url);
    assert.ok(!/thread/.test(h.headers.referer || ''), 'and does not learn which page it was');
  }
  assert.equal(page.hits.find((h) => h.url === '/own.mp4').headers.cookie, 'login=SECRET');
});

test('CDN that bans foreign Referers but allows none', async () => {
  const cdn = await site((req, res) => {
    if (req.headers.referer) {
      res.writeHead(403);
      return res.end();
    }
    return req.url.endsWith('.ts') ? answer(res, 'video/mp2t', TS) : answer(res, M3U8, PLAYLIST);
  });
  const tv = await startFakeTv();
  cleanups.push(() => tv.close());
  const { device } = (await g.api('POST', '/api/devices', { location: tv.location })).body;
  const played = tv.waitForPlayback();
  const r = await g.api('POST', '/api/cast', { deviceId: device.id, mode: 'proxy', media: { url: `${cdn.base}/a.m3u8`, pageUrl: 'http://127.0.0.1/watch' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await played).ok, true);
  // The extension saw the request and knows: there was no Referer.
  cdn.hits.length = 0;
  await g.api('POST', '/api/extract', { url: 'http://127.0.0.1/watch', verifyOnly: true, candidates: [{ url: `${cdn.base}/a.m3u8`, noReferer: true }] });
  assert.deepEqual(cdn.hits.map((h) => h.headers.referer), [undefined]);
});

test('a public name that points at the home network does not count as a home page', () => {
  for (const u of ['http://192.168.1.5/x', 'http://nas/x', 'http://nas.local/x', 'http://localhost:1/', 'http://[fd00::1]/']) assert.equal(isPrivateHostUrl(u), true, u);
  for (const u of ['https://evil.example/', 'http://localhost.evil.example/', 'http://8.8.8.8/', 'nonsense']) assert.equal(isPrivateHostUrl(u), false, u);
});

// ---- choosing the delivery --------------------------------------------------

test('direct only when an anonymous client gets the same video, over plain http for DLNA', async () => {
  const s = await site((req, res) => {
    const anonymous = !req.headers.referer;
    if (anonymous && /gated/.test(req.url)) return answer(res, req.url.includes('typed') ? M3U8 : 'text/html', '<html>请在浏览器打开</html>');
    if (anonymous && /short/.test(req.url)) return answer(res, 'video/mp4', Buffer.concat([Buffer.from('\0\0\0\x18ftypisom', 'latin1'), Buffer.alloc(100)]));
    if (req.url.endsWith('.ts')) return req.url.includes('/seg-html') ? answer(res, 'video/mp2t', '<html></html>') : answer(res, 'video/mp2t', TS);
    return answer(res, M3U8, PLAYLIST);
  });
  const hls = (path) => probeDirect({ url: s.base + path, kind: 'hls' });
  assert.equal(await hls('/ok/a.m3u8'), true);
  assert.equal(await hls('/gated/a.m3u8'), false);
  assert.equal(await hls('/gated/typed.m3u8'), false, 'right type, wrong content');
  assert.equal(await hls('/seg-html/a.m3u8'), false, 'playlist open, segments not');
  assert.equal(await probeDirect({ url: `${s.base}/short.mp4`, kind: 'progressive', length: 5e6 }), false, 'placeholder clip');
  assert.equal(await probeDirect({ url: 'https://cdn.example/a.mp4', kind: 'progressive' }, { plainHttp: true }), false);
});

test('without ffmpeg: DASH to a DLNA TV says what is missing', () => {
  const { execFileSync } = require('node:child_process');
  const out = execFileSync(process.execPath, ['-e', `
    const { CastManager } = require(${JSON.stringify(require.resolve('../src/cast'))});
    const cm = new CastManager({ port: 1 });
    const plan = (type, media) => cm.plan({ url: 'http://127.0.0.1:9/x', headers: {}, ...media }, { type, renderer: { supports: async () => 'unknown' } }).catch((e) => e.code);
    Promise.all([plan('dlna', { kind: 'dash', mime: 'application/dash+xml' }), plan('web', { kind: 'progressive', mime: 'video/x-flv' }), plan('dlna', { kind: 'hls', mime: 'x' })])
      .then((r) => { console.log(r.join()); process.exit(0); });
  `], { env: { ...process.env, ANYCAST_FFMPEG: '/nonexistent' }, encoding: 'utf8' });
  assert.equal(out.trim(), 'NEEDS_FFMPEG,NEEDS_FFMPEG,proxy');
});

test('addresses: --advertise wins, a TV browser gets the address it already uses', async () => {
  const cm = g.gw.casts;
  assert.equal(await cm.baseUrlFor({ host: '10.9.9.9' }), `http://127.0.0.1:${g.gw.port}`);
  assert.equal(await cm.baseUrlFor({ host: '172.17.0.1', origin: 'http://192.168.1.10:9000' }), 'http://192.168.1.10:9000');
  assert.equal(authority('192.168.1.10:80', 8090), '192.168.1.10:80');
  assert.equal(authority('fd00::1', 8090), '[fd00::1]:8090');
});

test('--host with a specific address: ffmpeg still finds the gateway', { skip: !ffmpegAvailable() || process.platform !== 'linux' }, async (t) => {
  const dir = require('./fixtures/media').dir();
  t.after(() => dir.remove());
  dir.make('h264', 'v.mp4', 1);
  const origin = await startOrigin({ realDir: dir.path });
  const gw = createGateway({ port: 0, discovery: false, watch: false, advertiseHost: '127.0.0.2' });
  await gw.listen('127.0.0.2');
  const tv = await startFakeTv();
  try {
    const d = await gw.devices.addDlna(tv.location);
    const played = tv.waitForPlayback();
    await gw.casts.cast({ deviceId: d.id, mode: 'transcode', media: { url: `${origin.base}/real/v.mp4`, headers: origin.browserHeaders() } });
    assert.equal((await played).ok, true);
  } finally {
    await gw.close();
    await tv.close();
    await origin.close();
  }
});

// ---- devices ----------------------------------------------------------------

test('watching the status never takes the Chromecast away from another app', async () => {
  const cc = await startFakeChromecast();
  const s = await site((req, res) => answer(res, req.url.endsWith('.ts') ? 'video/mp2t' : M3U8, req.url.endsWith('.ts') ? TS : PLAYLIST));
  try {
    const { device } = (await g.api('POST', '/api/devices', { type: 'chromecast', host: '127.0.0.1', port: cc.port })).body;
    const { session } = (await g.api('POST', '/api/cast', { deviceId: device.id, media: { url: `${s.base}/a.m3u8` } })).body;
    const launches = () => cc.state.messages.filter((m) => m === 'receiver:LAUNCH').length;
    assert.equal(launches(), 1);
    cc.switchApp('YouTube');
    await until(async () => (await g.api('GET', `/api/sessions/${session.id}`)).body.status.state === 'stopped');
    await g.api('POST', `/api/sessions/${session.id}/control`, { action: 'pause' });
    await g.api('POST', `/api/sessions/${session.id}/control`, { action: 'stop' });
    assert.equal(launches(), 1);
    assert.equal(cc.state.app, 'YouTube');
    // Casting again is what may replace it.
    await g.api('POST', '/api/cast', { deviceId: device.id, media: { url: `${s.base}/a.m3u8` } });
    assert.equal(launches(), 2);
  } finally {
    g.gw.devices.remove('cast:127.0.0.1', { force: true });
    await cc.close();
  }
});

test('a TV that comes back on another port is controlled there', async () => {
  const udn = 'uuid:moving-tv';
  const first = await startFakeTv({ udn });
  const a = await g.gw.devices.addDlna(first.location, { usn: `${udn}::x` });
  await first.close();
  const second = await startFakeTv({ udn });
  cleanups.push(() => second.close());
  const b = await g.gw.devices.addDlna(second.location, { usn: `${udn}::x` });
  assert.equal(b.id, a.id);
  assert.equal(b.renderer.desc.location, second.location);
  assert.notEqual((await b.renderer.getStatus()).state, 'unknown');
  const cast = (host) => g.gw.devices.addChromecast({ id: 'cc', name: 'x', host });
  assert.equal(cast('10.0.0.1').renderer, cast('10.0.0.1').renderer, 'same address: keep the connection');
  assert.equal(cast('10.0.0.2').renderer.host, '10.0.0.2');
  g.gw.devices.remove('cast:cc');
});

test('an address taken over by another TV no longer leads to the old one', async () => {
  let udn = 'uuid:living';
  const tv = await startFakeTv({ udn: 'uuid:living', name: '客厅' });
  const desc = await (await fetch(tv.location)).text();
  await tv.close();
  const s = await site((req, res) => answer(res, 'text/xml', desc.replace('uuid:living', udn)));
  await g.gw.devices.addDlna(`${s.base}/d.xml`, { usn: `${udn}::x` });
  assert.ok(g.gw.devices.get('dlna:uuid:living'));
  udn = 'uuid:bedroom';
  await g.gw.devices.addDlna(`${s.base}/d.xml`, { usn: `${udn}::x` });
  assert.equal(g.gw.devices.get('dlna:uuid:living'), null);
  assert.ok(g.gw.devices.get('dlna:uuid:bedroom'));
});

test('a TV that answers at two addresses is not switched back and forth', async () => {
  const udn = 'uuid:two-cards';
  const one = await startFakeTv({ udn });
  const two = await startFakeTv({ udn });
  cleanups.push(() => two.close());
  const add = (tv) => g.gw.devices.addDlna(tv.location, { usn: `${udn}::x` });
  const { renderer } = await add(one);
  assert.equal((await add(two)).renderer, renderer);
  assert.equal((await add(two)).location, one.location);
  await one.close();
  g.gw.devices.knownLocations.get(two.location).ignoredUntil = 0;
  assert.equal((await add(two)).location, two.location, 'moved for real');

  const cc = await startFakeChromecast();
  const seen = (host, port) => g.gw.devices.seenChromecast({ id: 'dual', name: 'x', host, port });
  try {
    const first = await seen('127.0.0.1', cc.port);
    assert.equal((await seen('127.0.0.2', cc.port)).address, first.address);
  } finally {
    await cc.close();
  }
  assert.equal((await seen('127.0.0.2', 1)).address, '127.0.0.2:1');
  g.gw.devices.remove('cast:dual');
});

test('pairing code: enough to be a TV, not to use the gateway', async () => {
  const own = await startGateway({ token: 'long secret', watch: false });
  try {
    const get = (path) => fetch(own.base + path).then((r) => r.status);
    const code = own.gw.receiverCode;
    assert.match(code, /^\d{8}$/);
    assert.equal(await get('/api/receivers/check'), 401);
    assert.equal(await get(`/api/receivers/check?token=${code}`), 200);
    assert.equal(await get(`/api/info?token=${code}`), 401);
    assert.equal(await get('/api/info?token=long%20secret'), 200);
  } finally {
    await own.gw.close();
  }
});

test('a TV that breaks off its reply does not hang the request; one that is off fails fast', async () => {
  const tv = await startFakeTv();
  const desc = await (await fetch(tv.location)).text();
  await tv.close();
  const s = await site((req, res) => {
    if (req.method === 'GET') return answer(res, 'text/xml', desc);
    const action = /#(\w+)/.exec(req.headers.soapaction)[1];
    const body = `<s:Envelope><s:Body><u:${action}Response></u:${action}Response></s:Body></s:Envelope>`;
    res.writeHead(200, { 'content-length': body.length + 2 });
    return res.write(body, () => setTimeout(() => res.destroy(), 10));
  });
  const d = await g.gw.devices.addDlna(`${s.base}/d.xml`);
  await d.renderer.load({ url: 'http://x/a.mp4', mime: 'video/mp4', title: 't' });
  await s.close();
  const t = Date.now();
  await assert.rejects(d.renderer.load({ url: 'http://x/a.mp4', mime: 'video/mp4' }), /可能已关机/);
  assert.ok(Date.now() - t < 1000);
});

test('odd device names cannot break the list', async () => {
  const [dev] = castDevicesFromPacket({
    answers: [{ type: TYPE.PTR, name: GOOGLECAST, data: `Odd.${GOOGLECAST}` }, { type: TYPE.TXT, name: `Odd.${GOOGLECAST}`, data: { fn: true, id: true } }],
    additionals: [],
    authorities: [],
  }, '10.0.0.9');
  assert.equal(dev.name, 'Odd');
  const added = await g.api('POST', '/api/devices', { type: 'chromecast', host: '10.0.0.9', name: { a: 1 } });
  assert.equal((await g.api('GET', '/api/devices')).status, 200);
  await g.api('POST', '/api/devices/remove', { id: added.body.device.id });
  assert.ok(!(await g.api('GET', '/api/devices')).body.devices.some((d) => d.host === '10.0.0.9'));
});

test('discovery follows the network: new addresses get a socket, vanished ones are dropped', async () => {
  let now = [];
  const ready = [];
  const sockets = new InterfaceSockets({
    name: 'test', interfaces: () => now.map((address) => ({ address })), onMessage: () => {}, onReady: (s, a) => ready.push(a),
  });
  try {
    sockets.sync();
    assert.deepEqual(sockets.addresses(), ['0.0.0.0'], 'no network yet');
    now = ['127.0.0.1'];
    sockets.each(() => {});
    assert.deepEqual(sockets.addresses(), ['127.0.0.1']);
    await until(() => ready.includes('127.0.0.1'));
    let used = 0;
    sockets.each(() => used++);
    assert.equal(used, 1);
  } finally {
    sockets.close();
  }
});
