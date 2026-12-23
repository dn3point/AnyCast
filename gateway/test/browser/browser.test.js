'use strict';
// Browser-level tests (Playwright + Chromium): page sniffer, bookmarklet
// hand-off through the phone UI, and the real extension end to end.
//   npm run test:browser
// Set ANYCAST_SHOTS=<dir> to save screenshots of the phone UI.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startOrigin } = require('../fixtures/origin');
const { startFakeTv } = require('../../tools/fake-dlna-tv');
const { startGateway, serve, until } = require('../helpers');
const { createGateway } = require('../../src/server');
const { ipv4Interfaces } = require('../../src/discovery/interfaces');
const media = require('../fixtures/media');
const { ffmpegAvailable } = require('../../src/transcode');

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  chromium = null;
}
const SKIP = !chromium && 'playwright not installed';
const ROOT = path.join(__dirname, '..', '..', '..');
const EXT_DIR = path.join(ROOT, 'extension');
const SNIFFER = fs.readFileSync(path.join(EXT_DIR, 'sniffer.js'), 'utf8');
const SHOTS = process.env.ANYCAST_SHOTS || null;

let origin;
let g;
let tv;
let browser;

test.before(async () => {
  if (SKIP) return;
  origin = await startOrigin();
  g = await startGateway();
  tv = await startFakeTv({ name: '客厅电视（模拟）' });
  await g.api('POST', '/api/devices', { location: tv.location });
  browser = await chromium.launch();
});

test.after(async () => {
  if (SKIP) return;
  await browser?.close();
  await g.gw.close();
  await tv.close();
  await origin.close();
});

async function collectSniffer(context) {
  await context.addInitScript(() => {
    window.__found = { items: [], drm: null, mse: false };
    window.addEventListener('message', (e) => {
      if (!e.data || e.data.__anycast !== 1) return;
      if (e.data.items) window.__found.items.push(...e.data.items);
      if (e.data.drm) window.__found.drm = e.data.drm;
      if (e.data.mse) window.__found.mse = true;
    });
  });
  await context.addInitScript(SNIFFER);
}

test('sniffer: catches the manifest an MSE player fetches, and flags MSE', { skip: SKIP }, async () => {
  const context = await browser.newContext();
  await collectSniffer(context);
  const page = await context.newPage();
  await page.goto(`${origin.base}/set-cookie`);
  await page.goto(`${origin.base}/mse.html`);
  await page.waitForFunction(() => document.title.endsWith('ready'));
  const found = await page.evaluate(() => window.__found);
  const master = found.items.find((i) => i.url === `${origin.base}/hls/master.m3u8`);
  assert.ok(master, JSON.stringify(found));
  assert.ok(found.items.some((i) => i.kind === 'hls'), 'content-type confirms HLS');
  assert.equal(found.mse, true);
  await context.close();
});

test('sniffer: asking for DRM support is not DRM, attaching keys is', { skip: SKIP }, async () => {
  const context = await browser.newContext();
  // No commercial CDM here: pretend Clear Key is one.
  await context.addInitScript(() => {
    const real = navigator.requestMediaKeySystemAccess.bind(navigator);
    navigator.requestMediaKeySystemAccess = (name, cfg) => real(name === 'com.test.drm' ? 'org.w3.clearkey' : name, cfg);
  });
  await collectSniffer(context);
  const page = await context.newPage();
  for (const [url, drm] of [['/drm.html', null], ['/drm.html?play', 'com.test.drm']]) {
    await page.goto(origin.base + url);
    await page.waitForFunction(() => document.title === 'DRM ready');
    assert.equal(await page.evaluate(() => window.__found.drm), drm, url);
  }
  await context.close();
});

test('bookmarklet -> phone UI -> TV plays (full user flow)', { skip: SKIP }, async () => {
  // 1. The phone UI builds the bookmarklet for this gateway.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const ui = await phone.newPage();
  await ui.goto(g.base + '/');
  await ui.waitForFunction(() => document.getElementById('bookmarklet').href.startsWith('javascript:'));
  const href = await ui.getAttribute('#bookmarklet', 'href');
  await ui.waitForSelector('#devices .item');
  if (SHOTS) await ui.screenshot({ path: path.join(SHOTS, 'phone-home.png'), fullPage: true });

  // 2. On a video site (MSE player, hot-link protected), run the bookmarklet
  //    exactly as the browser would evaluate the javascript: URL.
  const site = await phone.newPage();
  await site.goto(`${origin.base}/mse.html`);
  await site.waitForFunction(() => document.title.endsWith('ready'));
  await site.evaluate((code) => (0, eval)(decodeURIComponent(code)), href.slice('javascript:'.length));
  const sheet = site.locator('#anycast-sheet');
  await sheet.waitFor();
  assert.match(await sheet.innerText(), /找到 \d+ 个视频地址/);
  if (SHOTS) await site.screenshot({ path: path.join(SHOTS, 'bookmarklet-sheet.png') });
  const handoff = await sheet.locator('a').getAttribute('href');
  assert.ok(handoff.startsWith(`${g.base}/#p=`));

  // 3. Hand-off page: candidates are verified by the gateway with the page's cookie.
  //    (This test site has a private address, so the page asks first.)
  ui.once('dialog', (d) => d.accept());
  await ui.goto(handoff);
  await ui.waitForSelector('#candidates .item');
  assert.equal(await ui.locator('#handoffTitle').innerText(), 'MSE 播放页 ready');
  const firstCandidate = await ui.locator('#candidates .item').first().innerText();
  assert.match(firstCandidate, /HLS/);
  assert.equal(await ui.evaluate(() => location.hash), '', 'payload removed from the address bar');

  // 4. Cast.
  const playback = tv.waitForPlayback();
  await ui.click('#castBtn');
  const result = await playback;
  assert.ok(result.ok, result.error);
  await ui.waitForSelector('#now:not([hidden])');
  await ui.waitForFunction(() => document.getElementById('nowState').textContent.includes('播放中'));
  assert.match(await ui.locator('#nowMode').innerText(), /网关代理/);
  if (SHOTS) await ui.screenshot({ path: path.join(SHOTS, 'phone-casting.png'), fullPage: true });

  // 5. Remote control from the phone.
  await ui.click('#playPause');
  await ui.waitForFunction(() => document.getElementById('nowState').textContent.includes('已暂停'));
  assert.equal(tv.state.transport, 'PAUSED_PLAYBACK');
  await ui.click('#stopBtn');
  await ui.waitForSelector('#now[hidden]', { state: 'attached' });
  await phone.close();
});

test('bookmarklet: finds what starts playing after it was opened, also with a strict CSP', { skip: SKIP }, async () => {
  const context = await browser.newContext();
  const ui = await context.newPage();
  await ui.goto(g.base + '/');
  await ui.waitForFunction(() => document.getElementById('bookmarklet').href.startsWith('javascript:'));
  const href = await ui.getAttribute('#bookmarklet', 'href');
  const site = await context.newPage();
  await site.route('**/strict.html', (r) => r.fulfill({
    contentType: 'text/html', headers: { 'content-security-policy': "style-src 'none'" }, body: '<title>strict</title><body></body>',
  }));
  await site.goto(`${origin.base}/strict.html`);
  await site.evaluate((code) => (0, eval)(decodeURIComponent(code)), href.slice('javascript:'.length));
  const sheet = site.locator('#anycast-sheet');
  assert.match(await sheet.innerText(), /请现在点播放/);
  assert.equal(await sheet.evaluate((e) => getComputedStyle(e).position), 'fixed', 'styled despite the CSP');
  await site.evaluate(() => fetch('/open/index.m3u8').then((r) => r.text()));
  await site.waitForFunction(() => /找到 1 个视频地址/.test(document.getElementById('anycast-sheet').textContent));
  const payload = JSON.parse(Buffer.from((await sheet.locator('a').getAttribute('href')).split('#p=')[1], 'base64url'));
  assert.equal(payload.cands[0].url, `${origin.base}/open/index.m3u8`);
  await context.close();
});

test('phone UI: "copy code" works on the plain http page a phone sees', { skip: SKIP }, async (t) => {
  const lan = ipv4Interfaces()[0]?.address;
  if (!lan) return t.skip('no network interface');
  const own = createGateway({ port: 0, discovery: false });
  await own.listen('0.0.0.0');
  const lanBrowser = await chromium.launch({ args: ['--no-proxy-server'] }); // 127.0.0.1 would count as secure
  try {
    const page = await (await lanBrowser.newContext()).newPage();
    let asked = false;
    page.on('dialog', (d) => { asked = true; return d.dismiss(); });
    await page.goto(`http://${lan}:${own.port}/`);
    assert.equal(await page.evaluate(() => window.isSecureContext), false);
    await page.waitForFunction(() => document.getElementById('bookmarklet').href.startsWith('javascript:'));
    await page.click('#copyBm');
    await page.waitForFunction(() => /已复制/.test(document.body.textContent));
    assert.equal(asked, false);
    await page.click('#urlInput');
    await page.keyboard.press('Control+V');
    const code = await page.getAttribute('#bookmarklet', 'href');
    assert.equal(await page.inputValue('#urlInput'), code);
    // a browser that refuses to copy shows the whole code instead
    await page.evaluate(() => { document.execCommand = () => false; });
    await page.click('#copyBm');
    assert.equal(await page.inputValue('#bmCode'), code);
    assert.equal(asked, false);
  } finally {
    await lanBrowser.close();
    await own.close();
  }
});

test('phone UI: one site\'s cookie is not sent to the next; hand-off to a LAN address asks first', { skip: SKIP }, async () => {
  const context = await browser.newContext();
  const ui = await context.newPage();
  const sent = [];
  await ui.route('**/api/extract', (r) => {
    sent.push(r.request().postDataJSON());
    return r.fulfill({ json: { title: null, candidates: [], drm: null } });
  });
  const handoff = (p) => `${g.base}/#p=${Buffer.from(JSON.stringify(p)).toString('base64url')}`;
  await ui.goto(handoff({ page: 'https://a.example/v', title: 'A', cookie: 'A=secret', cands: [], frames: [] }));
  await ui.waitForFunction(() => document.getElementById('candidates').textContent.includes('没有找到'));
  assert.equal(sent[0].cookie, 'A=secret');
  await ui.fill('#urlInput', 'https://b.example/w');
  await ui.click('#extractBtn');
  await ui.waitForFunction(() => !document.getElementById('extractBtn').disabled);
  assert.equal(sent[1].url, 'https://b.example/w');
  assert.equal(sent[1].cookie, undefined);
  assert.equal(await ui.locator('#handoff').isHidden(), true);
  // Typed in for b.example, then a link to c.example.
  await ui.locator('details:has(#cookieInput) summary').click();
  await ui.fill('#cookieInput', 'B=secret');
  await ui.click('#extractBtn');
  await ui.waitForFunction(() => !document.getElementById('extractBtn').disabled);
  assert.equal(sent[2].cookie, 'B=secret');
  await ui.fill('#urlInput', 'https://c.example/x');
  await ui.click('#extractBtn');
  await ui.waitForFunction(() => !document.getElementById('extractBtn').disabled);
  assert.equal(sent[3].cookie, undefined);

  let asked = null;
  ui.on('dialog', (d) => { asked = d.message(); return d.dismiss(); });
  await ui.evaluate((h) => { location.hash = h; }, handoff({ page: 'http://192.168.1.1/reboot', cands: [] }).split('#')[1]);
  await ui.waitForTimeout(300);
  assert.match(asked, /192\.168\.1\.1/);
  assert.equal(sent.length, 4, 'nothing happened without consent');
  await context.close();
});

test('phone UI with an access token: asked once, then everything continues', { skip: SKIP }, async () => {
  const own = await startGateway({ token: 's3cret' });
  const context = await browser.newContext();
  try {
    const ui = await context.newPage();
    let prompts = 0;
    ui.on('dialog', (d) => {
      if (d.type() === 'prompt') prompts++;
      return d.accept('s3cret');
    });
    const p = { page: `${origin.base}/x`, title: 'T', cands: [{ url: `${origin.base}/open/index.m3u8` }], frames: [] };
    await ui.goto(`${own.base}/#p=${Buffer.from(JSON.stringify(p)).toString('base64url')}`);
    await ui.waitForSelector('#candidates .item');
    assert.equal(prompts, 1);
    await ui.waitForSelector('#tvCode:not([hidden])', { state: 'attached' });
    const code = await ui.evaluate(() => document.querySelector('#tvCode code').textContent);
    assert.match(code, /^\d{8}$/);
    // The TV page asks for the code, and does not need it a second time.
    const tvPage = await context.newPage();
    await tvPage.goto(`${own.base}/tv`);
    await tvPage.evaluate(() => localStorage.removeItem('anycast.receiver.token'));
    await tvPage.waitForSelector('#pair:not([hidden])');
    if (SHOTS) await tvPage.screenshot({ path: path.join(SHOTS, 'tv-pairing.png') });
    await tvPage.fill('#pairCode', '00000000');
    await tvPage.keyboard.press('Enter');
    await tvPage.waitForFunction(() => /配对码不对/.test(document.getElementById('pairText').textContent));
    await tvPage.fill('#pairCode', code);
    await tvPage.keyboard.press('Enter');
    const connected = () => tvPage.waitForFunction(() => /已连接/.test(document.getElementById('status').textContent));
    await connected();
    await tvPage.reload();
    await connected();
    assert.equal((await fetch(`${own.base}/api/devices?token=s3cret`).then((r) => r.json())).devices.length, 1);
    assert.equal((await fetch(`${own.base}/api/devices?token=${code}`)).status, 401, 'the code only allows being a TV');
  } finally {
    await context.close();
    await own.gw.close();
  }
});

test('phone UI: -10 s / +10 s work when the TV does not know the duration', { skip: SKIP }, async () => {
  const context = await browser.newContext();
  const ui = await context.newPage();
  const seeks = [];
  const session = { id: 's1', deviceName: 'TV', mode: 'proxy', phase: 'playing', attempts: [], title: 'x', live: false };
  await ui.route('**/api/sessions', (r) => r.fulfill({ json: { sessions: [session] } }));
  await ui.route('**/api/sessions/s1', (r) => r.fulfill({ json: { ...session, status: { state: 'playing', position: 2400, duration: 0 } } }));
  await ui.route('**/api/sessions/s1/control', (r) => { seeks.push(r.request().postDataJSON().value); return r.fulfill({ json: { ok: true } }); });
  await ui.goto(g.base + '/');
  await ui.waitForFunction(() => document.getElementById('posText').textContent === '40:00');
  await ui.click('#fwd10');
  await ui.click('#back10');
  await until(() => seeks.length >= 2);
  assert.deepEqual(seeks, [2410, 2390]);
  await context.close();
});

test('TV browser receiver: really plays HLS and DASH with the bundled players', { skip: SKIP || (!ffmpegAvailable() && 'ffmpeg not installed') }, async () => {
  const dir = media.dir();
  // Playwright's Chromium has no H.264, so VP9.
  dir.make('hls-vp9', 'index.m3u8', 6);
  dir.make('dash-vp9', 'manifest.mpd', 6);
  dir.make('vp9', 'film.webm', 6);
  const files = await startOrigin({ realDir: dir.path });
  const own = await startGateway();
  const strict = await chromium.launch({ args: ['--autoplay-policy=user-gesture-required'] });
  try {
    const page = await strict.newPage();
    const outside = [];
    page.on('request', (r) => { if (!r.url().startsWith(own.base) && !r.url().startsWith('blob:')) outside.push(r.url()); });
    await page.goto(`${own.base}/tv?name=${encodeURIComponent('测试电视')}`);
    const device = await until(async () => (await own.api('GET', '/api/devices')).body.devices[0]);
    assert.equal(device.name, '测试电视');
    let session;
    const status = async () => (await own.api('GET', `/api/sessions/${session.id}`)).body;
    for (const [file, mode] of [['index.m3u8', 'auto'], ['manifest.mpd', 'auto'], ['film.webm', 'auto'], ['film.webm', 'transcode']]) {
      const r = await own.api('POST', '/api/cast', { deviceId: device.id, mode, media: { url: `${files.base}/real/${file}`, headers: files.browserHeaders() } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      session = r.body.session;
      await until(() => page.evaluate(() => document.getElementById('v').currentTime > 0.5), 15000);
      const s = await until(async () => { const x = await status(); return x.phase !== 'starting' && x; }, 15000);
      assert.equal(s.phase, 'playing', `${file} ${mode}: ${JSON.stringify(s)}`);
      if (mode === 'auto') assert.equal(s.mode, 'proxy');
    }
    assert.deepEqual(outside, [], 'the TV needs nothing but the gateway');
    // Sound is blocked until a key is pressed; the volume slider must not stop the film.
    assert.equal((await until(async () => { const x = await status(); return x.status.muted && x; })).status.muted, true);
    await own.api('POST', `/api/sessions/${session.id}/control`, { action: 'volume', value: 40 });
    await page.waitForFunction(() => Math.round(document.getElementById('v').volume * 100) === 40);
    assert.equal(await page.evaluate(() => document.getElementById('v').paused), false);
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.getElementById('v').muted), false);
    // A broken video after a good one, then a good one again.
    const bad = await own.api('POST', '/api/cast', { deviceId: device.id, mode: 'direct', media: { url: `${files.base}/media/open.mp4` } });
    session = bad.body.session;
    const failed = await until(async () => { const x = await status(); return x.phase === 'failed' && x; }, 15000);
    assert.match(failed.problem, /无法播放/);
    session = (await own.api('POST', '/api/cast', { deviceId: device.id, media: { url: `${files.base}/real/film.webm`, headers: files.browserHeaders() } })).body.session;
    assert.equal((await until(async () => { const x = await status(); return x.phase !== 'starting' && x; }, 15000)).phase, 'playing');
  } finally {
    await strict.close();
    await own.gw.close();
    await files.close();
    dir.remove();
  }
});

test('headless extraction: finds the stream, but the page cannot reach the home network through it', { skip: SKIP }, async () => {
  const { extractWithHeadless } = require('../../src/extract/tools');
  const { makeGuard } = require('../../src/util/net-guard');
  const router = await serve((req, res) => res.end('router'));
  const page = await serve((req, res) => {
    if (req.url === '/go') {
      res.writeHead(307, { location: `http://localhost:${router.port}/redirected` });
      return res.end();
    }
    if (req.url.startsWith('/v/')) return res.end('#EXTM3U\n');
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(`<meta charset="utf-8"><title>片子</title><script>
      fetch('/v/a.m3u8');
      fetch('/go', { method: 'POST', body: 'x', mode: 'no-cors' }).catch(function () {});
      fetch('http://localhost:${router.port}/asked', { mode: 'no-cors' }).catch(function () {});
      new WebSocket('ws://localhost:${router.port}/socket');
    </script>`);
  });
  try {
    // Here "localhost" plays the router (::1 and 127.0.0.1 by name) and 127.0.0.1, by number, the internet.
    const real = makeGuard(() => false);
    const guard = { check: real.check, lookup: (h, o, cb) => cb(Object.assign(new Error('private'), { code: 'EPRIVATE' })) };
    const found = await extractWithHeadless(`${page.base}/`, { guard, timeoutMs: 8000 });
    assert.deepEqual(found.map((c) => c.url), [`${page.base}/v/a.m3u8`]);
    assert.equal(found[0].title, '片子');
    assert.ok(page.hits.some((h) => h.url === '/go'));
    assert.deepEqual(router.hits, []);
  } finally {
    await page.close();
    await router.close();
  }
});

/** Chromium with the real extension, connected to the test gateway. */
async function withExtension(t, fn) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycast-ext-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: true,
      args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`],
    });
  } catch (err) {
    t.skip(`cannot launch Chromium with extensions here: ${err.message.split('\n')[0]}`);
    return;
  }
  try {
    const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 10000 }));
    const extId = new URL(worker.url()).host;
    await worker.evaluate((gw) => chrome.storage.local.set({ gateway: gw }), g.base);
    const openPanel = async () => {
      const tabId = await worker.evaluate(async (u) => (await chrome.tabs.query({ url: u + '/*' }))[0].id, origin.base);
      const panel = await context.newPage();
      await panel.goto(`chrome-extension://${extId}/popup.html?tab=${tabId}`);
      return panel;
    };
    await fn({ context, worker, openPanel });
  } finally {
    await context.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}
const floatingButton = () => [...document.body.children].some((el) => el.shadowRoot === null && el.style.position === 'fixed');

test('extension: captures the stream with request headers and casts it', { skip: SKIP }, (t) => withExtension(t, async ({ context, worker, openPanel }) => {
  const site = await context.newPage();
  await site.goto(`${origin.base}/set-cookie`);
  await site.goto(`${origin.base}/mse.html`);
  await site.waitForFunction(() => document.title.endsWith('ready'));
  // Floating in-page button appears once something castable was found.
  await site.waitForFunction(floatingButton, null, { timeout: 5000 });

  const seen = await worker.evaluate(() => [...tabs.values()].flatMap((x) => x.items));
  const master = seen.find((i) => i.url.endsWith('/hls/master.m3u8'));
  assert.equal(master.how, 'network');
  assert.ok(master.headers.cookie.includes(origin.cookie), 'webRequest captured the real request headers');
  assert.equal(master.master, true, 'recognised by content');

  const panel = await openPanel();
  await panel.waitForSelector('#media .item');
  await panel.waitForFunction(() => /种清晰度/.test(document.querySelector('#media .item').textContent)); // verified by the gateway
  assert.match(await panel.locator('#media .item').first().innerText(), /HLS/);
  await panel.waitForSelector('#devices .item');
  const playback = tv.waitForPlayback();
  await panel.click('#cast');
  const result = await playback;
  assert.ok(result.ok, result.error);
  await panel.waitForFunction(() => /正在「.*」播放/.test(document.getElementById('msg').textContent));
  if (SHOTS) await panel.screenshot({ path: path.join(SHOTS, 'extension-panel.png') });
  assert.ok(origin.hits.some((h) => h.path === '/hls/master.m3u8' && h.cookie), 'gateway replayed the captured cookie');

  // The panel closes on the next tap; opened again it still has the controls.
  await panel.close();
  const again = await openPanel();
  await again.waitForSelector('#now:not([hidden])');
  const remote = await context.newPage();
  await remote.goto(await again.getAttribute('#openGateway', 'href'));
  await remote.waitForSelector('#now:not([hidden])');
  await again.click('[data-act="stop"]');
  await again.waitForSelector('#now[hidden]', { state: 'attached' });
}));

test('extension: the film is on top, not its subtitles, nor the previous episode', { skip: SKIP }, (t) => withExtension(t, async ({ context, worker, openPanel }) => {
  const site = await context.newPage();
  await site.goto(`${origin.base}/multi.html`);
  await site.waitForFunction(() => document.body.dataset.ready);
  const ranked = () => worker.evaluate(() => rank([...tabs.values()].find((x) => /multi/.test(x.page))).map((i) => i.url));
  await until(async () => (await ranked()).length === 4);
  assert.equal((await ranked())[0], `${origin.base}/multi/ep1/main.m3u8`);
  await site.evaluate(() => window.next());
  await until(async () => (await ranked()).length === 8);
  assert.equal((await ranked())[0], `${origin.base}/multi/ep2/main.m3u8`);
  // The gateway drops the parts: one entry per episode.
  const panel = await openPanel();
  await panel.waitForFunction(() => document.querySelectorAll('#media .item').length === 2);
  assert.match(await panel.locator('#media .item[aria-checked="true"]').innerText(), /第 2 集/);
  assert.match(await panel.locator('#media .item').nth(1).innerText(), /之前播放的视频/);
}));

test('extension: numbered pieces do not push the playlist out', { skip: SKIP }, (t) => withExtension(t, async ({ context, worker }) => {
  const site = await context.newPage();
  await site.goto(`${origin.base}/pieces.html`);
  await site.waitForFunction(() => document.body.dataset.ready);
  await site.waitForTimeout(300);
  const urls = await worker.evaluate(() => rank([...tabs.values()].find((x) => /pieces/.test(x.page))).map((i) => i.url));
  assert.deepEqual(urls, [`${origin.base}/open/index.m3u8`]);
}));

test('extension: player in an iframe of another site still gives the page its button', { skip: SKIP }, (t) => withExtension(t, async ({ context }) => {
  const site = await context.newPage();
  await site.goto(`${origin.base}/outer.html`);
  await site.waitForFunction(floatingButton, null, { timeout: 8000 });
}));
