'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startOrigin } = require('./fixtures/origin');
const media = require('./fixtures/media');
const { startFakeTv } = require('../tools/fake-dlna-tv');
const { startFakeChromecast } = require('./fixtures/fake-chromecast');
const { startGateway, until } = require('./helpers');
const { ffmpegAvailable, pickStreams, buildArgs } = require('../src/transcode');

const opts = { skip: !ffmpegAvailable() && 'ffmpeg not installed' };
let dir;
let origin;
let g;
let tv;
let tvId;
test.before(async () => {
  if (opts.skip) return;
  dir = media.dir();
  dir.make('vp9', 'vp9.webm');
  dir.make('h264', 'h264.mp4', 6);
  dir.make('video-only', '30080.m4s');
  dir.make('audio-only', '30280.m4s');
  origin = await startOrigin({ realDir: dir.path });
  g = await startGateway({ watch: { intervalMs: 50, graceMs: 200, timeoutMs: 5000 } });
  tv = await startFakeTv();
  tvId = (await g.api('POST', '/api/devices', { location: tv.location })).body.device.id;
});
test.after(async () => {
  if (opts.skip) return;
  await g.gw.close();
  await tv.close();
  await origin.close();
  dir.remove();
});

const cast = async (file, mode = 'transcode', deviceId = tvId, extra = {}) => {
  const r = await g.api('POST', '/api/cast', { deviceId, mode, media: { url: `${origin.base}/real/${file}`, headers: origin.browserHeaders(), ...extra } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.session;
};
const download = async (url, name) => {
  const res = await fetch(url);
  assert.equal(res.status, 200);
  const file = path.join(dir.path, name);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return { res, info: media.inspect(file) };
};

test('codecs that TS cannot carry are converted, not silently broken', opts, async () => {
  const s = await cast('vp9.webm');
  assert.equal(s.reencode, true);
  const { res, info } = await download(s.playUrl, 'a.ts');
  assert.equal(res.headers.get('content-type'), 'video/mp2t');
  assert.deepEqual(info.codecs, ['aac', 'h264']);
});

test('codecs the TV knows are copied', opts, async () => {
  const s = await cast('h264.mp4');
  assert.equal(s.reencode, false);
  assert.deepEqual((await download(s.playUrl, 'b.ts')).info.codecs, ['aac', 'h264']);
});

test('seeking restarts the stream at zero, so the reported position is right', opts, async () => {
  const s = await cast('h264.mp4');
  await until(async () => (await g.api('GET', `/api/sessions/${s.id}`)).body.phase === 'playing');
  const { info } = await download(`${s.playUrl}?ss=3`, 'c.ts');
  assert.ok(info.start < 0.2, `starts at ${info.start}`);
  assert.ok(Math.abs(info.duration - 3) < 0.5, `lasts ${info.duration}`);
  const r = await g.api('POST', `/api/sessions/${s.id}/control`, { action: 'seek', value: 3 });
  assert.equal(r.status, 200);
  assert.match(tv.state.uri, /\?ss=3$/);
  const st = (await g.api('GET', `/api/sessions/${s.id}`)).body.status;
  assert.equal(st.position, 3, 'TV says 0, the film is at 3');
  assert.ok(Math.abs(st.duration - 6) < 0.3);
});

test('Chromecast gets fragmented MP4 (it does not play a bare TS file)', opts, async () => {
  const cc = await startFakeChromecast();
  try {
    const id = (await g.api('POST', '/api/devices', { type: 'chromecast', host: '127.0.0.1', port: cc.port })).body.device.id;
    const s = await cast('h264.mp4', 'transcode', id);
    assert.equal(cc.state.loaded.contentType, 'video/mp4');
    assert.match(s.playUrl, /stream\.mp4$/);
    const { info } = await download(s.playUrl, 'd.mp4');
    assert.match(info.format, /mp4/);
    assert.deepEqual(info.codecs, ['aac', 'h264']);
  } finally {
    g.gw.devices.get('cast:127.0.0.1')?.renderer.close();
    await cc.close();
  }
});

test('separate picture and sound files found by the browser are recognised, joined and cast', opts, async () => {
  const url = (f) => `${origin.base}/real/${f}`;
  const r = await g.api('POST', '/api/extract', {
    url: `${origin.base}/watch.html`,
    verifyOnly: true,
    candidates: ['30080.m4s', '30280.m4s'].map((f) => ({ url: url(f), headers: origin.browserHeaders() })),
  });
  assert.equal(r.body.candidates.length, 1, JSON.stringify(r.body.candidates));
  const [c] = r.body.candidates;
  assert.equal(c.url, url('30080.m4s'));
  assert.equal(c.audioUrl, url('30280.m4s'));
  const played = tv.waitForPlayback();
  const s = (await g.api('POST', '/api/cast', { deviceId: tvId, media: c })).body.session;
  assert.equal(s.mode, 'transcode');
  assert.equal((await played).ok, true);
  assert.deepEqual((await download(s.playUrl, 'e.ts')).info.codecs, ['aac', 'h264']);
});

test('unreadable input is an error, not an endless silent stream', opts, async () => {
  const r = await g.api('POST', '/api/cast', { deviceId: tvId, mode: 'transcode', media: { url: `${origin.base}/media/open.mp4` } });
  assert.equal(r.body.code, 'UNREADABLE');
});

test('picks the best picture and the sound of the same HLS variant', () => {
  const info = {
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', height: 360 },
      { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2 },
      { index: 2, codec_type: 'video', codec_name: 'h264', height: 1080 },
      { index: 3, codec_type: 'audio', codec_name: 'aac', channels: 2 },
    ],
    programs: [{ streams: [{ index: 0 }, { index: 1 }] }, { streams: [{ index: 2 }, { index: 3 }] }],
  };
  const { video, audio } = pickStreams(info);
  assert.deepEqual([video.index, audio.index], [2, 3]);
});

test('ffmpeg may only talk to the relay', () => {
  const args = buildArgs({ inputs: ['http://127.0.0.1/x'] });
  const list = args[args.indexOf('-protocol_whitelist') + 1];
  assert.doesNotMatch(list, /file|concat|https/);
});
