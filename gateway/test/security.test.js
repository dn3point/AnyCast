'use strict';
// Who may use the gateway, what it may be made to fetch, and who gets the cookies.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startGateway, serve } = require('./helpers');
const { isPrivateAddress, siteOf } = require('../src/util/net-guard');
const { request } = require('../src/util/http-client');
const { extract } = require('../src/extract');
const tools = require('../src/extract/tools');

function raw(g, { method = 'GET', path: p = '/api/devices', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: g.gw.port, method, path: p, headers }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

let g;
test.before(async () => {
  g = await startGateway();
});
test.after(() => g.gw.close());

test('a web page the user visits cannot drive the gateway', async () => {
  const evil = { origin: 'https://evil.example' };
  const read = await raw(g, { headers: evil });
  assert.equal(read.status, 403);
  assert.equal(read.headers['access-control-allow-origin'], undefined);
  // The variant browsers send without asking first (no preflight).
  const cast = await raw(g, { method: 'POST', path: '/api/cast', headers: { ...evil, 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(cast.status, 403);
  const pre = await raw(g, { method: 'OPTIONS', path: '/api/cast', headers: { ...evil, 'access-control-request-method': 'POST' } });
  assert.equal(pre.headers['access-control-allow-origin'], undefined);
  assert.equal((await raw(g, { headers: { origin: 'null' } })).status, 403, 'sandboxed frame');
});

test('the extension, our own page and non-browser clients still work', async () => {
  for (const origin of ['chrome-extension://abcdefghijklmnop', 'moz-extension://3f2a-11', 'safari-web-extension://A1B2']) {
    const r = await raw(g, { headers: { origin } });
    assert.equal(r.status, 200);
    assert.equal(r.headers['access-control-allow-origin'], origin);
  }
  assert.equal((await raw(g, { headers: { origin: g.base } })).status, 200);
  assert.equal((await raw(g)).status, 200);
});

test('DNS rebinding: requests for a public host name are refused', async () => {
  assert.equal((await raw(g, { headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await raw(g, { path: '/', headers: { host: 'evil.example:8090' } })).status, 403);
  for (const host of ['192.168.1.5:8090', 'nas', 'nas.local:8090', 'gateway.lan', '[fd00::5]:8090']) {
    assert.equal((await raw(g, { headers: { host } })).status, 200, host);
  }
});

test('--allow-host opens a name for a reverse proxy', async () => {
  const own = await startGateway({ allowHosts: ['cast.example.com'] });
  try {
    assert.equal((await raw(own, { headers: { host: 'cast.example.com' } })).status, 200);
    assert.equal((await raw(own, { headers: { host: 'other.example.com' } })).status, 403);
  } finally {
    await own.gw.close();
  }
});

test('access token protects the API', async () => {
  const own = await startGateway({ token: 's3cret' });
  try {
    assert.equal((await raw(own)).status, 401);
    assert.equal((await raw(own, { headers: { authorization: 'Bearer nope' } })).status, 401);
    assert.equal((await raw(own, { headers: { authorization: 'Bearer s3cret' } })).status, 200);
    assert.equal((await raw(own, { path: '/api/devices?token=s3cret' })).status, 200);
    assert.equal((await raw(own, { path: '/' })).status, 200, 'the page itself loads and asks for the token');
  } finally {
    await own.gw.close();
  }
});

test('private address detection', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd12::1', '::ffff:192.168.1.1', '::ffff:7f00:1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  // 198.18/15 is what Clash-style proxies answer for every site ("fake-ip").
  for (const ip of ['8.8.8.8', '172.32.0.1', '198.18.0.7', '2606:4700::1', '::ffff:8.8.8.8']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('public pages cannot lead the gateway to private addresses', async () => {
  const inside = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    res.end(Buffer.alloc(100));
  });
  try {
    await assert.rejects(request(inside.base, { publicOnly: true }), { code: 'EPRIVATE' });
    await assert.rejects(request(`http://localhost:${inside.port}/`, { publicOnly: true }), { code: 'EPRIVATE' }, 'by name');
    const r = await g.api('POST', '/api/extract', {
      url: 'https://video.example/watch',
      verifyOnly: true,
      candidates: [{ url: `${inside.base}/router.mp4` }],
    });
    assert.equal(r.body.candidates.length, 0);
    const src = g.gw.relay.createSource({ url: `${inside.base}/a.ts`, publicOnly: true });
    assert.equal((await fetch(g.gw.relay.mainUrl(g.base, src))).status, 403);
    assert.equal(inside.hits.length, 0, 'never contacted');
  } finally {
    await inside.close();
  }
});

test('siteOf approximates the registrable domain', () => {
  assert.equal(siteOf('a.b.example.com'), 'example.com');
  assert.equal(siteOf('v.example.com.cn'), 'example.com.cn');
  assert.equal(siteOf('x.example.co.uk'), 'example.co.uk');
  assert.equal(siteOf('cdn.t.cn'), 't.cn');
  assert.equal(siteOf('10.0.0.1'), '10.0.0.1');
});

test('captured credentials stay with the site they belong to', () => {
  const src = g.gw.relay.createSource({
    url: 'https://www.site.com/master.m3u8',
    headers: { cookie: 'sid=1', authorization: 'Bearer t', referer: 'https://www.site.com/', 'user-agent': 'UA' },
    hostHeaders: { 'signed.cdn.net': { cookie: 'CloudFront-Policy=x', referer: 'https://www.site.com/' } },
    kind: 'hls',
  });
  const h = (u) => g.gw.relay.headersFor(src, u);
  assert.equal(h('https://www.site.com/k').cookie, 'sid=1');
  assert.equal(h('https://media.site.com/1.ts').cookie, 'sid=1', 'same site');
  const cdn = h('https://other-cdn.net/1.ts');
  assert.equal(cdn.cookie, undefined);
  assert.equal(cdn.authorization, undefined);
  assert.equal(cdn.referer, 'https://www.site.com/', 'still satisfies hot-link checks');
  const signed = h('https://signed.cdn.net/1.ts');
  assert.equal(signed.cookie, 'CloudFront-Policy=x', 'the CDN gets its own cookie, not the site\'s');
  assert.equal(signed.authorization, undefined);
});

test('a page "URL" can never become a yt-dlp option', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycast-ytdlp-'));
  const seen = path.join(dir, 'args');
  const bin = path.join(dir, 'yt-dlp');
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" >> ${seen}\necho '{}'\n`, { mode: 0o755 });
  const prev = process.env.ANYCAST_YTDLP;
  process.env.ANYCAST_YTDLP = bin;
  tools.resetToolCache();
  try {
    assert.ok(tools.ytdlpAvailable());
    fs.writeFileSync(seen, '');
    const r = await extract({ url: '--exec=touch /tmp/pwned' });
    assert.equal(r.candidates.length, 0);
    assert.equal(fs.readFileSync(seen, 'utf8'), '', 'not even started');
    await tools.extractWithYtdlp('--version');
    assert.match(fs.readFileSync(seen, 'utf8'), /\n--\n--version\n$/, 'and always after "--"');
  } finally {
    if (prev === undefined) delete process.env.ANYCAST_YTDLP;
    else process.env.ANYCAST_YTDLP = prev;
    tools.resetToolCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('abandoned sessions, and the cookies in them, are dropped', () => {
  const src = g.gw.relay.createSource({ url: 'https://a.example/x.mp4', headers: { cookie: 'sid=1' } });
  const session = { id: 'idle', deviceId: 'x', sources: [src], job: null, lastActivity: Date.now(), media: { headers: { cookie: 'sid=1' } } };
  g.gw.casts.sessions.set('idle', session);
  g.gw.casts.expireIdle(Date.now() + 5 * 3600e3);
  assert.ok(g.gw.casts.sessions.has('idle'));
  g.gw.casts.expireIdle(Date.now() + 7 * 3600e3);
  assert.ok(!g.gw.casts.sessions.has('idle'));
  assert.equal(g.gw.relay.get(src.id), undefined);
});

test('the command line refuses an access token that browsers cannot send', () => {
  const bin = require('node:path').join(__dirname, '../bin/anycast.js');
  const r = require('node:child_process').spawnSync(process.execPath, [bin, '--port', '0', '--no-discovery', '--token', '我的口令'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /访问令牌只能用英文/);
});
