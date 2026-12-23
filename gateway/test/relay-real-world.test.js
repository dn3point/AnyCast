'use strict';
// What CDNs and players do in practice: live windows that never end, gzip nobody
// asked for, dropped transfers, cookies per host, low-latency directives.

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { Relay } = require('../src/proxy/relay');
const { rewriteMpd } = require('../src/proxy/dash');
const { startGateway, serve } = require('./helpers');

let g;
const cleanups = [];
test.before(async () => {
  g = await startGateway();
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
const uris = (playlist) => playlist.split('\n').filter((l) => l.startsWith('http'));
const M3U8 = 'application/vnd.apple.mpegurl';

test('a live stream can run for days: old segments are recycled, the playlist is not', () => {
  const relay = new Relay({ maxEntries: 100 });
  const src = relay.createSource({ url: 'http://x/live.m3u8', kind: 'hls' });
  const key = relay.addEntry(src, 'http://x/key.bin', 'key');
  let last;
  for (let i = 0; i < 5000; i++) last = relay.addEntry(src, `http://x/${i}.ts`, 'segment');
  assert.ok(src.entries.size <= 100);
  assert.equal(src.entries.get(0).url, 'http://x/live.m3u8');
  assert.equal(src.entries.get(key).url, 'http://x/key.bin');
  assert.equal(src.entries.get(last).url, 'http://x/4999.ts');
  assert.equal(src.entries.get(last - 50).url, 'http://x/4949.ts', 'the current window is intact');
  assert.equal(src.entryIndex.size, src.entries.size);
  relay.close();
});

test('gzip-compressed playlist (although identity was requested) is still rewritten', async () => {
  const s = await site((req, res) => {
    res.writeHead(200, { 'content-type': M3U8, 'content-encoding': 'gzip' });
    res.end(zlib.gzipSync('#EXTM3U\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n'));
  });
  const res = await fetch(relayUrl({ url: `${s.base}/a.m3u8`, kind: 'hls' }));
  assert.equal(res.headers.get('content-encoding'), null);
  assert.match(uris(await res.text())[0], /\/r\/.*seg\.ts$/);
});

test('a TV asking for a byte range of a playlist gets the whole, rewritten playlist', async () => {
  const s = await site((req, res) => {
    const body = '#EXTM3U\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n';
    if (!req.headers.range) {
      res.writeHead(200, { 'content-type': M3U8 });
      return res.end(body);
    }
    res.writeHead(206, { 'content-type': M3U8, 'content-range': `bytes 0-9/${body.length}` });
    return res.end(body.slice(0, 10));
  });
  const res = await fetch(relayUrl({ url: `${s.base}/a.m3u8`, kind: 'hls' }), { headers: { range: 'bytes=0-9' } });
  assert.equal(res.status, 200);
  assert.equal(uris(await res.text()).length, 1);
});

test('transfer dropped by the CDN is resumed where it broke; the TV notices nothing', async () => {
  const film = Buffer.alloc(3 * 1024 * 1024);
  for (let i = 0; i < film.length; i += 4) film.writeUInt32BE(i, i);
  let drops = 0;
  const s = await site((req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Number(m[2]) : film.length - 1;
    const head = { 'content-type': 'video/mp4', 'content-length': end - start + 1, 'accept-ranges': 'bytes', etag: '"v1"' };
    if (m) head['content-range'] = `bytes ${start}-${end}/${film.length}`;
    res.writeHead(m ? 206 : 200, head);
    if (drops < 3) {
      drops++;
      res.write(film.subarray(start, Math.min(end + 1, start + 700000)), () => setTimeout(() => res.destroy(), 20));
    } else res.end(film.subarray(start, end + 1));
  });
  const url = relayUrl({ url: `${s.base}/film.mp4` });
  const whole = Buffer.from(await (await fetch(url)).arrayBuffer());
  assert.equal(drops, 3);
  assert.ok(whole.equals(film));
  assert.equal(s.hits[1].headers['if-range'], '"v1"');
  drops = 0;
  const part = Buffer.from(await (await fetch(url, { headers: { range: 'bytes=1000-2999999' } })).arrayBuffer());
  assert.equal(drops, 3);
  assert.ok(part.equals(film.subarray(1000, 3000000)), 'also for a range the TV asked for');
});

test('a source that cannot resume fails visibly instead of delivering a damaged file', async () => {
  const s = await site((req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 100000 });
    res.write(Buffer.alloc(5000), () => setTimeout(() => res.destroy(), 20));
  });
  const src = g.gw.relay.createSource({ url: `${s.base}/x.mp4` });
  await assert.rejects(fetch(g.gw.relay.mainUrl(g.base, src)).then((r) => r.arrayBuffer()));
  assert.match(src.stats.lastError, /cannot resume/);
});

test('cookies: the playlist host and the CDN each get their own', async () => {
  const cdn = await site((req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp2t' });
    res.end(Buffer.alloc(188 * 4, 0x47));
  });
  const main = await site((req, res) => {
    res.writeHead(200, { 'content-type': M3U8 });
    res.end(`#EXTM3U\n#EXTINF:4,\nhttp://localhost:${cdn.port}/1.ts\n#EXT-X-ENDLIST\n`);
  });
  const headers = { cookie: 'sid=SECRET', authorization: 'Bearer T', referer: 'https://site/' };
  const run = async (hostHeaders) => {
    const list = await (await fetch(relayUrl({ url: `${main.base}/a.m3u8`, kind: 'hls', headers, hostHeaders }))).text();
    await (await fetch(uris(list)[0])).arrayBuffer();
    return cdn.hits.pop().headers;
  };
  const bare = await run();
  assert.equal(bare.cookie, undefined);
  assert.equal(bare.authorization, undefined);
  assert.equal(bare.referer, 'https://site/');
  assert.equal((await run({ [`localhost:${cdn.port}`]: { cookie: 'cdn=1' } })).cookie, 'cdn=1');
  assert.equal(main.hits[0].headers.cookie, 'sid=SECRET');
});

test('low-latency HLS reload directives reach the origin', async () => {
  const s = await site((req, res) => {
    res.writeHead(200, { 'content-type': M3U8 });
    res.end('#EXTM3U\n#EXTINF:4,\nseg.ts\n');
  });
  await (await fetch(`${relayUrl({ url: `${s.base}/live.m3u8?k=1`, kind: 'hls' })}?_HLS_msn=5&_HLS_part=2&x=y`)).text();
  assert.equal(s.hits[0].url, '/live.m3u8?k=1&_HLS_msn=5&_HLS_part=2');
});

test('DASH: a live manifest cannot send the player back to the original address', () => {
  const out = rewriteMpd('<MPD type="dynamic"><Location>http://cdn/x.mpd</Location><Period/></MPD>', 'http://cdn/x.mpd', () => 'http://gw/r/a/d0/');
  assert.doesNotMatch(out, /cdn/);
});

test('DASH: "../" and host-relative paths stay inside the relay', async () => {
  const s = await site((req, res) => {
    if (req.url.endsWith('.mpd')) {
      res.writeHead(200, { 'content-type': 'application/dash+xml' });
      return res.end('<MPD type="static"><Period><AdaptationSet><SegmentTemplate media="../video/$Number$.m4s" initialization="/init/$RepresentationID$.mp4"/></AdaptationSet></Period></MPD>');
    }
    res.writeHead(200, { 'content-type': 'video/mp4' });
    return res.end(req.url);
  });
  const mpd = await (await fetch(relayUrl({ url: `${s.base}/a/b/manifest/x.mpd`, kind: 'dash' }))).text();
  const base = /<BaseURL>([^<]+)</.exec(mpd)[1];
  const media = /media="([^"]+)"/.exec(mpd)[1].replace('$Number$', '7');
  const init = /initialization="([^"]+)"/.exec(mpd)[1].replace('$RepresentationID$', 'v1');
  assert.equal(await (await fetch(new URL(media, base))).text(), '/a/b/video/7.m4s');
  assert.equal(await (await fetch(new URL(init, base))).text(), '/init/v1.mp4');
  assert.equal((await fetch(`${base}..%2f..%2f..%2fsecret`)).status, 403);
});

test('DASH: a hostile manifest cannot point ffmpeg at local files', () => {
  const out = rewriteMpd('<MPD><Period><BaseURL>file:///etc/</BaseURL></Period></MPD>', 'http://cdn/x.mpd', () => 'http://gw/r/a/d0/');
  assert.doesNotMatch(out, /file:/);
});
